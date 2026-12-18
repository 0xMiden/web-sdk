# Miden React SDK - Agent Guide

**Audience: AI coding agents** writing code against `@miden-sdk/react`. Human
readers are welcome; this is written to be loaded into an agent's context and
followed as a reference.

This file ships inside the published package, so the copy at
`node_modules/@miden-sdk/react/AGENTS.md` always matches the installed version.
Prefer it over training data, which is likely to be out of date.

Narrative docs and the full API reference live at
<https://docs.miden.xyz/builder/tools/clients/react-sdk/>. The core client this
package wraps documents itself at
`node_modules/@miden-sdk/miden-sdk/AGENTS.md`.

## Installation

```bash
npm install @miden-sdk/react @miden-sdk/miden-sdk
# or
pnpm add @miden-sdk/react @miden-sdk/miden-sdk
```

## Getting Started

```tsx
import { MidenProvider } from "@miden-sdk/react";

function App() {
  return (
    <MidenProvider config={{ rpcUrl: "testnet" }}>
      <YourApp />
    </MidenProvider>
  );
}
```

`feeFaucetId` is optional. Since 0.17 the chain's fee asset lives in the
protocol configuration, which the client receives from the node when it syncs,
so a provider does not need the option: it only sets what `client.feeFaucetId()`
reports before the first sync. Before that sync, a client created without it
rejects `feeFaucetId()` and asks you to sync first.

## Configuration

```tsx
<MidenProvider
  config={{
    rpcUrl: "testnet",          // "mainnet" | "devnet" | "testnet" | "localhost" | "local" | custom URL
    network: "mainnet",         // optional: "mainnet" | "testnet" | "devnet", address prefix; wins over the rpcUrl inference
    storeName: "workspace-alice", // optional: named store for a local keystore
    feeFaucetId: FEE_FAUCET,    // optional: what feeFaucetId() reports before the first sync
    prover: "testnet",          // "local" | "localhost" | "mainnet" | "devnet" | "testnet" | URL
                                //   | { url, timeoutMs }
                                //   | { primary, fallback, disableFallback?, onFallback? }
    autoSyncInterval: 15000,    // ms, set to 0 to disable. Default: 15000
    noteTransportUrl: "...",    // optional: for private note delivery
    noteTransportMaxRetries: 3, // optional: in-call retries of a private note send
                                //   after a transient transport failure. 0..10, default 3
    noteTransportRetryIntervalMs: 250, // optional: delay before the first retry, doubling
                                //   for each later one. 0..60000 ms, default 250.
                                //   Together: at most 120000 ms of total backoff,
                                //   interval * (2^retries - 1). Retries hold the
                                //   provider lock, blocking other client calls;
                                //   0 retries suits a latency-sensitive UI
    useWorker: true,            // default true; see the warning below before changing
    proverTimeoutMs: 10000,     // optional: remote-prover request timeout
    proverUrls: { testnet: "...", devnet: "..." },  // optional: override network prover URLs
    seed: seedBytes,            // optional: 32-byte Uint8Array for a deterministic RNG
    callbackTimeoutMs: 120000,  // optional: connected-signer callback wait in ms; unset leaves sign unlimited,
                                //   so a stalled signer holds the batch and later worker calls.
                                //   Contract: https://github.com/0xMiden/web-sdk/blob/main/packages/react-sdk/README.md#keystore-callback-timeouts
  }}
  loadingComponent={<Loading />}  // shown during WASM init
  errorComponent={(error) => <Error error={error} />}  // function form receives the Error
>
```

Keep the `config` object's identity stable: define it outside the component,
or memoize it with `useMemo` when the component that renders `MidenProvider`
re-renders. Without a signer provider, each new `config` object makes
`MidenProvider` re-create its client and leave the replaced one running.

`storeName` selects a named local store. A connected signer selects its own
store. `useSessionAccount` keeps a separate session for each named local store.
Before you reopen or delete a workspace store, stop work that uses its client,
unmount the provider, and call `terminate()` on that client.

`errorComponent` accepts either a static element or a function. Only the
function form is handed the `Error`, so use it whenever you want to show what
actually failed.

**`useWorker` has one trap worth stating up front.** It defaults to `true` and
should stay that way in browsers and extensions, so the UI stays responsive
while WASM is busy. Set it to `false` when you pass a `CallbackProver` (a native
iOS/Android prover behind a Capacitor plugin): the worker boundary serializes
the prover with `TransactionProver.serialize()`, which has no encoding for the
callback variant and **silently downgrades to `"local"`**, so your callback
never fires and nothing reports an error. Also set it to `false` in a
single-WebView native shell (Capacitor host, Tauri, Electron preload), where the
UI thread is not competing with WASM anyway.

| Network | Use When |
|---------|----------|
| `mainnet` | Production, with real funds |
| `devnet` | Development, testing with fake tokens |
| `testnet` | Pre-production testing |
| `localhost` | Local node at `http://localhost:57291` |

## Reading Data (Query Hooks)

Query hooks return `{ ...data, isLoading, error, refetch }`. The data fields are spread directly onto the result object, with hook-specific names (no generic `data` field).

### List Accounts
```tsx
const { accounts, wallets, faucets, isLoading, error, refetch } = useAccounts();

// accounts - AccountHeader[] (every tracked account)
// wallets  - mirrors `accounts` (both fields are @deprecated)
// faucets  - always `[]`
```

Protocol 0.15 removed faucet-vs-wallet from the account id, so the two cannot be
split from headers alone. `wallets` is an alias of `accounts` and `faucets` is
always empty; both are marked `@deprecated`. Use `accounts`, and detect faucets
**per-account** with `account.isFaucet()` after loading the full `Account` via
`useAccount`.

`useAccounts().error` is always `null` - the hook swallows fetch failures and
leaves `accounts` at its last value, so don't gate UI on it. Read
`useMiden().error` for provider-init failures instead.

### Get Account Details
```tsx
const { account, assets, getBalance, isLoading, error, refetch } = useAccount(accountId);

// account   - Account object: .id(), .nonce(), .bech32id(), .isFaucet()
// assets    - AssetBalance[] of { assetId, amount, symbol?, decimals? }
// getBalance(faucetId) - bigint balance for one token
```

Prefer the hook's `getBalance(faucetId)`, which takes the id as a string.
`account.vault().getBalance(...)` exists but wants an `AccountId` instance, not
a string, so it throws if you hand it the same value.

### Get Notes
```tsx
const { notes, consumableNotes, noteSummaries, consumableNoteSummaries } = useNotes();

// notes - all input notes for this account
// consumableNotes - payments (P2ID and P2IDE notes) ready to claim; other
//   scripts, such as another trader's public PSWAP order, are left out
// noteSummaries / consumableNoteSummaries - same lists, projected to UI-friendly summaries
```

### Check Sync Status
```tsx
const { syncHeight, isSyncing, lastSyncTime, sync, error } = useSyncState();

// Manual sync
await sync();
```

### Get Token Metadata
```tsx
const { assetMetadata } = useAssetMetadata([faucetId]); // string[], NOT a bare string

// assetMetadata - Map<string, AssetMetadata>, each { assetId, symbol?, decimals? }
const meta = assetMetadata.get(faucetId);
meta?.symbol;    // "TEST"
meta?.decimals;  // 8
```

Pass an array even for a single asset. The hook calls `.filter` on its argument,
so a bare string throws a runtime `TypeError`.

Metadata is read from the node the provider's client was created against
(`client.endpoint()`), so nothing is fetched until the provider is ready.
Reads from a previous client or cache generation cannot repopulate the cache
after a reset. The current client can fetch the same asset while an old read
is still pending.

## Writing Data (Mutation Hooks)

Most mutation hooks return `{ <action>, result, isLoading, stage, error, reset }`:
the action callback is named after the hook (`send`, `consume`, `mint`, ...) and
the resolved value is on `result`. That holds for `useSend`, `useMultiSend`,
`useBatch`, `useConsume`, `useMint`, `useBridge`, `useWithdrawUsdcx`, `useClaimAggLayerDeposit`, `useSwap`, `useCreateNetworkNote`,
`useTransaction` and the `usePswap*` family.

**The busy flag is not `isLoading` everywhere.** Every write hook returns its
action plus `error` and `reset`, but the families differ in what they call the
in-progress flag, and only the transaction family has a `stage`:

| Family | Hooks | Busy flag | `stage`? |
|---|---|---|---|
| Transaction | `useSend`, `useMultiSend`, `useBatch`, `useMint`, `useConsume`, `useSwap`, `useBridge`, `useWithdrawUsdcx`, `useClaimAggLayerDeposit`, `useCreateNetworkNote`, `useTransaction`, all four `usePswap*` writes | `isLoading` | yes |
| Account create / import | `useCreateWallet`, `useCreateFaucet`, `useImportAccount` | `isCreating` (`isImporting` for the last) | no |
| Everything else names its own | `useChainAnchor().isCapturing`, `usePreview().isPreviewing`, `useExportStore()` / `useExportNote().isExporting`, `useImportStore()` / `useImportNote().isImporting` | as named | no |

Three more sit outside the pattern: `useWaitForCommit()` returns
`{ waitForCommit }` and nothing else, `useWaitForAccountUpdate()` returns
`{ waitForAccountUpdate, unsubscribe, account, isWaiting, error, reset }` (its
busy flag is `isWaiting`, not `isLoading`), and `useCompile()` is not a write hook at
all (see [Hook Reference](#hook-reference)). `useResendPrivateNotes()` returns
`{ resend, isLoading, error }`: it has the busy flag but no `result`, `stage` or
`reset`.

Destructuring `isLoading` off a hook that doesn't return one yields `undefined`,
which disables no button and reports no error. **The exported `Use*Result`
interface is authoritative over this table** - read it before destructuring.

**Transaction stages:** `idle` -> `executing` -> `proving` -> `submitting` -> `complete`

### Create Wallet
```tsx
const { createWallet, wallet, isCreating, error, reset } = useCreateWallet();

const account = await createWallet({
  storageMode: "private",  // "private" | "public". Default: "private"
  authScheme: AuthScheme.Falcon, // AuthScheme.Falcon | AuthScheme.ECDSA. Default: Falcon
  initSeed: seedBytes,     // optional: Uint8Array for a deterministic account id
});
```

`storageMode` is `StorageMode`, which is `"public" | "private"` only. There is
no `"network"` storage mode for a wallet - network accounts are built through
the network-account auth component, not this flag.

`authScheme` takes `AuthScheme.Falcon` or `AuthScheme.ECDSA`, the string const
`{ Falcon: "falcon", ECDSA: "ecdsa" }` this package re-exports, and the same
holds for `useCreateFaucet`, the seed import of `useImportAccount` and
`useSessionAccount`'s `walletOptions`. Omitting it uses `DEFAULTS.AUTH_SCHEME`,
which is `AuthScheme.Falcon`. The numeric wasm enum values `2` (Falcon) and `1`
(ECDSA) still pass through unchanged; any other value rejects with
`Unknown auth scheme`.

### Send Tokens
```tsx
const { send, stage } = useSend();

await send({
  from: senderAccountId,
  to: recipientAccountId,
  assetId: tokenFaucetId,
  amount: 1000n,
  noteType: "private",  // "private" | "public"
});
```

A private send relays the note to the recipient once the transaction commits.
If that does not happen after the transaction was submitted, `send` rejects with
a `PrivateNoteDeliveryError` (code `PRIVATE_NOTE_DELIVERY_FAILED`) carrying
`transactionId`, `commitment` (`"committed"` or `"unknown"`), `delivered`,
`undelivered` and `cause`. The transaction is not undone and the SDK keeps no
queue, so nothing re-sends the note unless you do; see
[Retry Undelivered Private Notes](#retry-undelivered-private-notes).

### Send to Multiple Recipients
```tsx
const { sendMany } = useMultiSend();

await sendMany({
  from: senderAccountId,
  assetId,
  recipients: [
    { to: recipient1, amount: 500n },
    { to: recipient2, amount: 300n },
  ],
});
```

Every private recipient is attempted even if an earlier relay fails; any note
not delivered rejects the call with the same `PrivateNoteDeliveryError`.
`useTransaction` behaves the same way for the notes it relays to
`privateNoteTarget`, which it checks before anything executes.

### Submit a Multi-Transaction Batch
```tsx
const { batch } = useBatch();
const client = useMidenClient();

const sendReq = await client.newSendTransactionRequest(
  alice, bob, token, NoteType.Private, 50n, null, null
);
const consumeReq = await client.newConsumeTransactionRequest([note], bob);

const { blockNumber } = await batch({
  items: [
    { account: alice, request: sendReq },
    { account: bob, request: consumeReq },  // may consume notes from earlier items in the batch
  ],
});
```

Each item pairs a tracked account with a pre-built `TransactionRequest`. The batch is proven and submitted atomically: either every tx lands or none. Each tx is proven inside the batch primitive by the client's built-in local prover, so `MidenProvider`'s `prover` setting and its fallback do not apply to batches. In the browser the batch runs in the client's Web Worker, so the page stays responsive while it proves; with `useWorker: false`, or without `Worker` support, it proves on the calling thread and blocks the page until it settles, so keep batches small there. Through the worker, `sign` waits without a limit unless `callbackTimeoutMs` sets one, so a stalled signer holds the batch and later worker calls; set a finite timeout as the [complete contract](https://github.com/0xMiden/web-sdk/blob/main/packages/react-sdk/README.md#keystore-callback-timeouts) shows. Items can target multiple accounts; later items may consume notes produced by earlier ones (push order must respect producer-before-consumer).

### Claim Notes
```tsx
const { consume } = useConsume();

await consume({
  accountId: myAccountId,
  notes: [noteId1, noteId2],  // note IDs, InputNoteRecords, or Note objects
});
```

Consuming runs each note's script. A P2ID or P2IDE payment moves its assets
into the account, and a note running another script can also move assets out.
Check `isStandardPayment(record)` first when the note's origin is unknown.

### Mint Tokens (Faucet Owner)
```tsx
const { mint } = useMint();

await mint({
  faucetId: myFaucetId,
  targetAccountId: recipientAccountId,
  amount: 10000n,
});
```

### Bridge Out (AggLayer)
```tsx
const { bridge } = useBridge();

// Emits a public B2AGG note that the bridge account consumes, burning the
// asset so it can be claimed at the destination Ethereum address.
await bridge({
  from: senderAccountId,
  bridgeAccount: bridgeAccountId,
  assetId: tokenFaucetId,
  amount: 100n,
  destinationNetwork: 1, // AggLayer-assigned network id
  destinationAddress: "0x000000000000000000000000000000000000dEaD",
});
```

### Withdraw USDCx (Circle xReserve)
```tsx
const { withdrawUsdcx } = useWithdrawUsdcx();

// Emits a public burn note that the USDCx faucet consumes; Circle releases
// USDC to the 32-byte recipient on the destination domain.
await withdrawUsdcx({
  from: senderAccountId,
  faucetId: usdcxFaucetId,
  amount: 1_000_000n,
  destinationDomain: 6,
  destinationRecipient: "0x" + evmAddress.slice(2).padStart(64, "0"),
});
```

A `number` amount on any transaction hook must be a safe integer; pass a
`bigint` above `2 ** 53 - 1`.

### Claim an Inbound AggLayer Deposit
```tsx
const { claimAggLayerDeposit } = useClaimAggLayerDeposit();

// Emits the public CLAIM note the bridge consumes to mint the deposit; the
// bridge is declared as a foreign account. `scale` is an integer from 0 to 18.
const { txId, note } = await claimAggLayerDeposit({
  from: senderAccountId,
  bridgeAccount: bridgeAccountId,
  proof, // ClaimProofData
  leaf, // ClaimLeafData
  scale: 10,
});
```

### Create a Network Note
```tsx
const { createNetworkNote } = useCreateNetworkNote();

// Builds a Public custom-script note carrying a NetworkAccountTarget
// attachment; the targeted network account auto-consumes it on-chain.
// Provide exactly one of `script` or `recipient`.
const { txId, note } = await createNetworkNote({
  accountId: senderAccountId,
  target: networkAccountId,
  script: myNoteScript, // or: recipient: myRecipient
});

note.isNetworkNote(); // true
```

### Create Faucet
```tsx
const { createFaucet, faucet, isCreating, error, reset } = useCreateFaucet();

const account = await createFaucet({
  tokenSymbol: "TOKEN",     // required. NOT `symbol`
  tokenName: "Token",       // optional: defaults to tokenSymbol
  decimals: 8,              // Default: 8
  maxSupply: 1000000n,      // required. bigint | number
  storageMode: "public",    // "private" | "public". Default: "private"
  authScheme: AuthScheme.Falcon, // AuthScheme.Falcon | AuthScheme.ECDSA. Default: Falcon
});
```

## Common Patterns

### Show Transaction Progress
```tsx
function SendButton() {
  const { send, stage, isLoading, error } = useSend();

  const handleSend = async () => {
    try {
      await send({ from, to, assetId, amount });
    } catch (err) {
      console.error("Transaction failed:", err);
    }
  };

  return (
    <div>
      <button onClick={handleSend} disabled={isLoading}>
        {isLoading ? `${stage}...` : "Send"}
      </button>
      {error && <p>Error: {error.message}</p>}
    </div>
  );
}
```

### Retry Undelivered Private Notes
```tsx
import {
  PrivateNoteDeliveryError,
  useResendPrivateNotes,
  useSend,
} from "@miden-sdk/react";

const { send } = useSend();
const { resend, isLoading, error } = useResendPrivateNotes();

try {
  await send({ from, to, assetId, amount: 100n, noteType: "private" });
} catch (err) {
  if (err instanceof PrivateNoteDeliveryError) {
    // The transaction went through; only the delivery is outstanding.
    await resend({ transactionId: err.transactionId, notes: err.undelivered });
  }
}
```

`resend` syncs once and then relays every note through `runExclusive`. A note
whose transaction has not committed yet still fails and comes back in a new
`PrivateNoteDeliveryError` with `commitment: "unknown"`; repeating a resend is
safe because delivery is idempotent by note id. A note whose transaction this
client could not apply is not in its store, so it cannot be resent from here.

### Format Token Amounts
```tsx
import { formatAssetAmount, parseAssetAmount } from "@miden-sdk/react";

// Display: 1000000n with 8 decimals → "0.01"
const display = formatAssetAmount(balance, 8);

// User input: "0.01" with 8 decimals → 1000000n
const amount = parseAssetAmount("0.01", 8);
```

`parseAssetAmount` accepts an unsigned decimal string and throws for an empty,
negative or malformed amount; `formatAssetAmount` puts a single leading minus on
a negative value.

### Display Note Summary
```tsx
import { getNoteSummary, formatNoteSummary } from "@miden-sdk/react";

const summary = getNoteSummary(note);
const text = formatNoteSummary(summary);  // "1.5 TOKEN"
```

### Wait for Transaction Confirmation
```tsx
const { waitForCommit } = useWaitForCommit();

// After sending
const result = await send({ ... });
await waitForCommit({ txId: result.txId });
```

### Wait for External Account Update
```tsx
const { waitForAccountUpdate, unsubscribe, isWaiting } =
  useWaitForAccountUpdate();

const updated = await waitForAccountUpdate(accountId, {
  slot: "counter::value",
  timeoutMs: 30_000,
  intervalMs: 1_000,
});
```

### Access Client Directly
```tsx
const client = useMidenClient();

// For advanced operations not covered by hooks, e.g.
const height = await client.getSyncHeight();
```

**Not everything is on this client.** This is the `WebClient`, which has no
header reads; a `MidenClient` reads them with `client.chain.getBlockHeader(100)`
(see the web client guide), but a hook-based app holds no `MidenClient`, and
opening a second one would open a second store. Use the standalone `RpcClient`,
whose `getBlockHeaderByNumber` you construct yourself with an endpoint. Take it from `client.endpoint()`, the URL
of the node the client was created against, so the reads go to the network the
provider is configured for.

```tsx
import { RpcClient, Endpoint } from "@miden-sdk/miden-sdk";

// signature: getBlockHeaderByNumber(blockNum?: number, includeMmrProof?: boolean)
const rpc = new RpcClient(new Endpoint(client.endpoint()!));
const header = await rpc.getBlockHeaderByNumber(100, false);
```

### Pay the Fee on a Hand-Built Request

Fees are settled in the chain's native fee asset at rate 1/1, and miden-client
commits that conversion info through the transaction's auth args itself. The one
thing it will not invent is the SALT the info is committed under, because every
multisig flavour reuses that salt as its transaction summary's replay guard.

So hooks that build their own request (`useSend`, `useMultiSend`, `useConsume`,
`useMint`, `useCreateNetworkNote`, `usePswapCreate`, `usePswapConsume`,
`usePswapCancel`) declare a salt for you where the executing account needs one.
The hooks that take a request *from you* - `useTransaction`, `useBatch`,
`usePreview`, `useChainAnchor` - cannot. A bare `new TransactionRequestBuilder()` is fine for
an ordinary account at any base fee; against a multisig on a fee-charging chain
it fails with `FeeConversionInfoRequired` naming the component. So this matters
for multisig, and for controlling the salt.

`usePswapCancelByOrder` is the exception in the first group: it resolves the
order and builds the request inside miden-client, so the SDK never declares
anything. Same split: ordinary accounts are fine, multisig is not, so cancel by
note with `usePswapCancel` there.

Ask the client for a builder that already carries it. The factory form of
`request` hands you the client, so this needs no extra plumbing:

```tsx
import { AccountId } from "@miden-sdk/miden-sdk";
import { useTransaction } from "@miden-sdk/react";

const { execute } = useTransaction();

await execute({
  accountId,
  request: async (client) =>
    (
      await client.feeAwareTransactionRequestBuilder(
        AccountId.fromHex(accountId)
      )
    )
      .withCustomScript(script)
      .build(),
});
```

The argument is the account that **executes** the request - the one whose auth
procedure pays - not the recipient. For any account that is not a multisig the builder comes
back untouched, so it is a safe drop-in; a zero base fee is not a second
condition, since 0.17 a multisig resolves its auth args whatever the chain
charges. `withAuthArgs` and `withFeeConversionSalt` are mutually exclusive:
miden-client has each setter clear the other, so whichever is called last wins
rather than producing an error. Never call either on a builder this method
returned for a multisig - it already carries the three-word auth args, and
either setter discards them. Pass `feeConversionSalt` in the options instead, building a fresh `Word` per call - the parameter is moved across the WASM boundary, so a reused handle arrives as "no salt given" and one is drawn.

A request you did not build, such as a finished one a dApp hands to a wallet,
cannot go back through the builder. Add the multisig auth args to it with
`await client.withFeeAwareAuth(request, accountId)`: it returns a copy with the
auth args the builder would set, and returns any other account's request
unchanged. For a multisig it refuses a request that already has an auth
argument (`AUTH_ALREADY_SET`). To set auth args you build yourself, such as a
custom auth procedure's, on a finished request, use
`request.withAuthArgs(preimage)`; in the browser build it consumes the `Felt`s
it is given.

### Prevent Race Conditions
```tsx
const client = useMidenClient();   // throws if the provider is not ready
const { runExclusive } = useMiden();

// The callback takes NO arguments - close over the client instead.
await runExclusive(async () => {
  const height = await client.getSyncHeight();
  // further operations that must not interleave with other client calls
});
```

`runExclusive` is typed `<T>(fn: () => Promise<T>) => Promise<T>`. Writing
`async (client) => ...` binds `client` to `undefined` and fails at the first
property access, which reads like an initialization bug rather than a signature
mistake.

## External Signer Integration

For wallets using external key management, use the pre-built signer providers.
**Get the package names right - the React bindings live in their own packages,
separate from the core integration:**

| Provider | Import from | Core package (not the provider) |
|---|---|---|
| Para | `@miden-sdk/para-react` | `@miden-sdk/para` |
| Turnkey | `@miden-sdk/turnkey-react` | `@miden-sdk/turnkey` |
| MidenFi wallet | `@miden-sdk/miden-wallet-adapter-react` | `@miden-sdk/miden-wallet-adapter-base` |

### Para (EVM Wallets)
```tsx
import { ParaSignerProvider, useParaSigner } from "@miden-sdk/para-react";

<ParaSignerProvider apiKey="your-api-key" environment="PRODUCTION">
  <MidenProvider config={{ rpcUrl: "testnet" }}>
    <App />
  </MidenProvider>
</ParaSignerProvider>

// Access Para-specific data
const { para, wallet, isConnected } = useParaSigner();
```

`apiKey` and `environment` are both required. `environment` is one of `BETA`,
`PROD`, `SANDBOX`, `DEV`, `DEVELOPMENT`, `PRODUCTION`.

### Turnkey
```tsx
import { TurnkeySignerProvider } from "@miden-sdk/turnkey-react";

// `config` is REQUIRED and must carry `defaultOrganizationId`.
// Only `apiBaseUrl` has a default (https://api.turnkey.com).
// The provider does NOT read VITE_TURNKEY_ORG_ID or any other env var -
// read it yourself and pass it in.
<TurnkeySignerProvider
  config={{ defaultOrganizationId: import.meta.env.VITE_TURNKEY_ORG_ID }}
>
  <MidenProvider config={{ rpcUrl: "testnet" }}>
    <App />
  </MidenProvider>
</TurnkeySignerProvider>

// Or with the base URL set explicitly:
<TurnkeySignerProvider config={{
  apiBaseUrl: "https://api.turnkey.com",
  defaultOrganizationId: "your-org-id",
}}>
  ...
</TurnkeySignerProvider>
```

Connect via passkey authentication:
```tsx
import { useSigner } from "@miden-sdk/react";
import { useTurnkeySigner } from "@miden-sdk/turnkey-react";

// useSigner() handles connect/disconnect
const { isConnected, connect, disconnect } = useSigner();
await connect();  // triggers passkey flow, auto-selects account

// useTurnkeySigner() exposes Turnkey-specific extras
const { client, account, setAccount } = useTurnkeySigner();
```

### MidenFi Wallet Adapter
```tsx
import { MidenFiSignerProvider } from "@miden-sdk/miden-wallet-adapter-react";

<MidenFiSignerProvider network="testnet">
  <MidenProvider config={{ rpcUrl: "testnet" }}>
    <App />
  </MidenProvider>
</MidenFiSignerProvider>
```

### Using the Unified Signer Interface
```tsx
import { useSigner } from "@miden-sdk/react";

// Works with any signer provider above
const { isConnected, connect, disconnect, name } = useSigner();

if (!isConnected) {
  return <button onClick={connect}>Connect {name}</button>;
}
```

### Building a Custom Signer Provider
```tsx
import { AccountStorageMode } from "@miden-sdk/miden-sdk";
import { SignerContext } from "@miden-sdk/react";

<SignerContext.Provider value={{
  name: "MyWallet",
  storeName: `mywallet_${userAddress}`,  // unique per user for DB isolation
  isConnected: true,
  accountConfig: {
    publicKeyCommitment: userPublicKeyCommitment,  // Uint8Array
    storageMode: AccountStorageMode.private(),  // an instance, not a string
  },
  signCb: async (pubKey, signingInputs) => {
    // Route to your signing service
    return signature;  // Uint8Array
  },
  connect: async () => { /* trigger wallet connection */ },
  disconnect: async () => { /* clear session */ },
}}>
  <MidenProvider config={{ rpcUrl: "testnet" }}>
    <App />
  </MidenProvider>
</SignerContext.Provider>
```

### Custom Account Components

Signer providers can attach custom `AccountComponent` instances to accounts
via the `customComponents` field on `SignerAccountConfig`. This is useful for
including application-specific logic compiled from `.masp` packages (e.g. a
DEX component or custom smart contract) alongside the default auth and basic
wallet components.

```tsx
import { SignerContext, type SignerAccountConfig } from "@miden-sdk/react";
import { AccountComponent } from "@miden-sdk/miden-sdk";

// Load a compiled .masp component (e.g. from your build pipeline)
const myDexComponent: AccountComponent = await loadCompiledComponent();

const accountConfig: SignerAccountConfig = {
  publicKeyCommitment: userPublicKeyCommitment,
  accountType: "RegularAccountUpdatableCode",
  storageMode: myStorageMode,
  customComponents: [myDexComponent],
};
```

Components are appended to the `AccountBuilder` after the default basic wallet
component and before `build()` is called, so the account always includes wallet
functionality plus any extras you provide. The field is optional - omitting it
or passing an empty array preserves the default behavior.

## Account ID Formats

Both formats work interchangeably in all hooks:

```tsx
// Hex format
useAccount("0x1234567890abcdef");

// Bech32 format
useAccount("mtst1qy35...");

// Convert to bech32 for display
account.bech32id();  // "mtst1qy35..."
```

The bech32 prefix tracks the active network and is inferred from the client's
`endpoint()`: `mtst1` testnet, `mdev1` devnet (and a local node), `mm1`
mainnet. An endpoint naming no network, such as a custom mainnet RPC host, is
mainnet. Set `config.network` (`"mainnet" | "testnet" | "devnet"`) to override
the inference. Until the provider has a client, `bech32id()` and
`toBech32AccountId()` return the hex ID instead of guessing. Don't hardcode a prefix and don't pattern-match on one you
invented - `miden1` is not a Miden prefix.

## Hook Reference

Query hooks return `{ ...data, isLoading, error, refetch }`. Most mutation hooks return `{ <action>, result, isLoading, stage, error, reset }`; seven do not, and the exceptions are listed under [Writing Data](#writing-data-mutation-hooks) above. The exported `Use*Result` interface always wins over this table.

### Query (read)
| Hook | Data fields | Purpose |
|------|-------------|---------|
| `useAccounts()` | `accounts` (`wallets` mirrors it, `faucets` is always `[]`; both deprecated) | List local accounts. `error` is always `null` |
| `useAccount(id)` | `account`, `assets`, `getBalance(faucetId)` | Account details + balances |
| `useNotes(filter?)` | `notes`, `consumableNotes`, `noteSummaries`, `consumableNoteSummaries` | Input notes + UI summaries |
| `useNoteConsumability(note, { accountId? })` | `status` (`immediately`, `afterBlock` with `blockHeight`, or `never`), `consumability` | Screen a note, imported or not; an empty screen of tracked accounts is `never`; with none tracked, `status` stays null. Presentation only: claim from `useNotes().consumableNotes` |
| `useNoteStream(filter?)` | streaming variant of `useNotes` | Auto-updates as notes arrive. Each `StreamedNote` has `standardPayment` (true only for P2ID/P2IDE); check it before treating a note as funds or consuming it |
| `useSyncState()` | `syncHeight`, `isSyncing`, `lastSyncTime`, `sync()` | Sync status + manual trigger |
| `useSyncControl()` | `pauseSync()`, `resumeSync()`, `isPaused` | Pause/resume the auto-sync timer |
| `useAssetMetadata(ids?)` | `assetMetadata: Map<string, AssetMetadata>` | Token info. Takes a `string[]`, never a bare string |
| `useTransactionHistory(options?)` | `records`, `record`, `status` | Local transaction log. `record` / `status` are set when you pass a single id |
| `useSessionAccount()` | `account` | The signer's connected account |
| `useWaitForNotes(...)` | resolves when matching notes appear | Pull-style note waiting |
| `useWaitForAccountUpdate(accountId?, options?)` | `{ waitForAccountUpdate, unsubscribe, account, isWaiting, error, reset }` | Resolves with `Account` when commitment or storage `slot` / `mapKey` changes past baseline |
| `usePswapLineages()` | `lineages` | All tracked PSWAP order lineages |
| `usePswapLineagesFor(creator)` | `lineages` | Tracked PSWAP lineages for one creator |
| `usePswapLineage(orderId)` | `lineage` | One tracked PSWAP lineage by stable order id |

### Mutation (write)
| Hook | Action | Returns on success |
|------|--------|--------------------|
| `useCreateWallet()` | `createWallet({ storageMode })` | `Account` |
| `useCreateFaucet()` | `createFaucet({ symbol, decimals, ... })` | `Account` |
| `useImportAccount()` | `importAccount(...)` | `Account` |
| `useImportNote()` | `importNote(...)` | imported `InputNoteRecord` |
| `useExportNote()` | `exportNote(...)` | serialized note bytes |
| `useImportStore()` / `useExportStore()` | store import/export (deprecated: keep a separate store per signer through its `storeName`, or use `useImportNote()`, `useExportNote()` and `useImportAccount()`, and `useMidenClient().accounts.export(id)` to export an account) | bytes / `void` |
| `useSend()` | `send({ from, to, assetId, amount, noteType })` | `SendResult` (with `txId`, `note`) |
| `useMultiSend()` | `sendMany({ from, assetId, recipients })` | `TransactionResult` |
| `useBatch()` | `batch({ items })` - items are `{ account, request }` pairs | `BatchResult` (with `blockNumber`) |
| `useMint()` | `mint({ faucetId, targetAccountId, amount })` | `TransactionResult` |
| `useBridge()` | `bridge({ from, bridgeAccount, assetId, amount, destinationNetwork, destinationAddress })` | `TransactionResult` (emits an AggLayer B2AGG bridge-out note) |
| `useWithdrawUsdcx()` | `withdrawUsdcx({ from, faucetId, amount, destinationDomain, destinationRecipient })` | `TransactionResult` (emits a Circle xReserve USDCx burn note) |
| `useClaimAggLayerDeposit()` | `claimAggLayerDeposit({ from, bridgeAccount, proof, leaf, scale })` | `NetworkNoteResult` (emits an AggLayer CLAIM note) |
| `useCreateNetworkNote()` | `createNetworkNote({ accountId, target, script \| recipient, ... })` | `NetworkNoteResult` (`{ txId, note }`; note satisfies `note.isNetworkNote()`) |
| `useConsume()` | `consume({ accountId, notes })` | `TransactionResult`. Runs each note script; a P2ID or P2IDE payment moves assets in, other scripts can move assets out; check `isStandardPayment(record)` first |
| `useSwap()` | `swap({ ... })` | `TransactionResult` |
| `usePswapCreate()` | `pswapCreate({ accountId, offeredFaucetId, offeredAmount, requestedFaucetId, requestedAmount, ... })` | `TransactionResult` (creates partial-swap note) |
| `usePswapConsume()` | `pswapConsume({ accountId, note, fillAmount, noteFillAmount? })` - `note` accepts hex string \| `NoteId` \| `InputNoteRecord` \| `Note` | `TransactionResult` (fills PSWAP fully or partially) |
| `usePswapCancel()` | `pswapCancel({ accountId, note })` - creator only, reclaims unfilled offered asset | `TransactionResult` |
| `usePswapCancelByOrder()` | `pswapCancelByOrder({ orderId })` - creator only, resolves the current tip + creator from the tracked lineage | `TransactionResult` |
| `useTransaction()` | `execute({ ..., anchor?, privateNoteTarget? })` | `TransactionResult` (custom tx; `anchor` pins the reference block; `privateNoteTarget` relays the private output notes) |
| `useResendPrivateNotes()` | `resend({ transactionId, notes })` | `void`; rejects with `PrivateNoteDeliveryError` for notes still undelivered. Returns `{ resend, isLoading, error }` only |
| `useChainAnchor()` | `captureAnchor({ request })` | `ChainAnchor` (pins the current reference block for later replay) |
| `usePreview()` | `preview({ accountId, request, anchor? })` | `TransactionSummary` awaiting authorization; rejects `TRANSACTION_ALREADY_AUTHORIZED` when none is pending |
| `useExecuteProgram()` | `execute(...)` | program output |
| `useWaitForCommit()` | `waitForCommit({ txId })` | resolves when committed on-chain. Returns `{ waitForCommit }` only - no `result`, `isLoading`, `stage`, `error` or `reset` |

### Not a mutation hook

`useCompile()` returns `{ component, txScript, noteScript, isReady }`, where the
first three are themselves async compile functions wrapping `CompilerResource`.
There is no `compile` callback, no `isLoading` and no `reset`, and the options
field is `code`, not `source` (or `package`, a compiled `Package` or its `.masp`
bytes, in place of `code`; `libraries` and `namespace` apply to source only):

```tsx
const { noteScript, isReady } = useCompile();

const script = await noteScript({
  code: noteSource,
  libraries: [{ namespace: "my_lib", code: libSource, linking: Linking.Static }],
});
```

`Linking.Static` copies a helper library like `my_lib` into the script.
`Linking.Dynamic` is only for procedures installed on an account the transaction
reaches; a helper linked dynamically compiles and then fails at execution.

### Context (provider access)

These read provider state rather than chain state, so they have no `refetch` and
no `isLoading` of their own.

| Hook | Returns | Purpose |
|------|---------|---------|
| `useMiden()` | `client`, `isReady`, `isInitializing`, `error`, `sync`, `runExclusive`, `prover`, `signerAccountId`, `signerConnected` | Provider state and the WASM serialization lock. Throws outside a `MidenProvider` |
| `useMidenClient()` | `WebClient` | The raw client. **Throws** if the provider is not ready, so guard on `useMiden().isReady` |
| `useSigner()` | `isConnected`, `connect`, `disconnect`, `name` | The unified external-signer interface, whichever provider is mounted |
| `useMultiSigner()` | `signers`, `activeSigner`, `connectSigner(name)`, `disconnectSigner()`, or **`null`** | Choosing between several signer providers. Returns `null` outside a `MultiSignerProvider` rather than throwing, so null-check it |

## Chain-Anchored Execution

Whenever one party signs a transaction summary and another party (or the same
party, later) executes it, every party has to derive the same summary. How
depends on what the summary binds.

**Multisig proposals (0.17+): no anchor.** A multisig summary binds a bound
block named in its auth args, and miden-client tracks that block when it
executes the request. Build the request with
`client.feeAwareTransactionRequestBuilder(accountId)`, which binds the current
sync height and also declares it with `withBlockNumbers`, and ship the request
bytes. Every party previews and executes at its own tip once its client has
synced to at least the bound block (the largest of `request.blockNumbers()`);
below it the call fails with `requested block N is after transaction reference
block M` until it syncs. `usePreview` does not sync, and `useTransaction` syncs
through the provider's `sync()`, which returns early while another sync runs, so
sync and then check the height before previewing or executing. A request from
`client.withFeeAwareAuth` does not declare the bound block, so the height check
below cannot read it: sync before previewing such a request, and sync again on
`requested block N is after transaction reference block M`.

```tsx
import { TransactionRequest } from "@miden-sdk/miden-sdk";

const { client, sync } = useMiden();
const { preview } = usePreview();
const { execute } = useTransaction();

// Proposer: resolve the request once and ship its bytes - a rebuild draws a
// new salt, so it would bind a different summary.
const request = (await client.feeAwareTransactionRequestBuilder(accountId))
  .withCustomScript(script)
  .build();
const summary = await preview({ accountId, request });

// Co-signer: re-derive from the proposer's bytes at the local tip and compare.
const received = TransactionRequest.deserialize(requestBytes);
await sync();
// The provider's sync() can return without reaching the tip (it returns early
// while another sync runs), so confirm the height before using the proposal.
const bound = Math.max(0, ...received.blockNumbers());
if ((await client.getSyncHeight()) < bound) {
  throw new Error("not synced to the proposal's bound block yet; retry");
}
const derived = await preview({ accountId, request: received });

// Executor: submit at the tip, after the same sync and height check.
await execute({ accountId, request: received, skipSync: true });
```

Do not re-execute a multisig proposal at an anchor: a node keeps account state
for only 50 blocks, so anchored re-execution of an older proposal fails with
`block N has been pruned`.

**Summaries that bind the reference block (single-signature co-signing):
anchor.** `useChainAnchor` captures that block; `usePreview` and
`useTransaction` replay against it.

```tsx
const { captureAnchor, isCapturing } = useChainAnchor();
const { preview, isPreviewing } = usePreview();
const { execute } = useTransaction();

// Signer: pin the reference block alongside the request.
const anchor = await captureAnchor({ request });

// Co-signer: rebuild the same summary from the same anchor and inspect it
// before authorizing. Rejects TRANSACTION_ALREADY_AUTHORIZED if none is pending.
const summary = await preview({ accountId, request, anchor });

// Executor: run it against the pinned block.
await execute({ accountId, request, anchor });
```

Without an anchor, each party deriving such a summary executes against its own
sync height, the summaries commit to different reference blocks, and the
commitments never match.
If you are debugging co-signers whose commitments disagree, or
`INVALID_CHAIN_ANCHOR` / `STALE_CLIENT` / `OPERATION_BUSY`, read
`node_modules/@miden-sdk/miden-sdk/skills/chain-anchored-execution/SKILL.md`
before changing anything - the failure modes there are not guessable from the
type signatures.

An anchor pins the reference block and chain data only. It does not pin account
state, so a matching commitment does not by itself prove the two parties agree
on the account.

## Type Imports

```tsx
import type {
  // Config
  MidenConfig,

  // Hook results
  QueryResult,
  MutationResult,
  AccountsResult,

  // SDK types (re-exported)
  Account,
  AccountId,
  Note,
  TransactionRecord,
} from "@miden-sdk/react";

// SDK types that @miden-sdk/react does not re-export
import type { FungibleAsset } from "@miden-sdk/miden-sdk";
```

## Troubleshooting

| Issue | Solution |
|-------|----------|
| "Client not ready" | Wrap component in `MidenProvider`, check `useMiden().isReady` |
| Transaction stuck | Check `stage` value, network connectivity, prover availability |
| Notes not appearing | Call `sync()` manually, check `autoSyncInterval` config |
| Bech32 address wrong or shown as hex | Verify `rpcUrl` names the intended network, or set `config.network`; a custom endpoint is mainnet unless `network` says otherwise |
| WASM init fails | Check browser compatibility, ensure WASM served with correct MIME type |
