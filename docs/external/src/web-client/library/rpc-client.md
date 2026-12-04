---
title: Stateless RPC client
sidebar_position: 60
---

# Query and submit without a local store

Use `RpcClient` when your application manages its own account and note state
or receives transactions proved elsewhere. It connects directly to a node
without opening IndexedDB or a SQLite store. It does not execute, prove or
apply transactions, update local account state, or deliver private output notes
through note transport.

```typescript
import { Endpoint, RpcClient } from "@miden-sdk/miden-sdk";

const rpc = new RpcClient(Endpoint.testnet());
```

`Endpoint.mainnet()`, `Endpoint.testnet()`, `Endpoint.devnet()` and
`Endpoint.localhost()` name the public networks and a local node. For a custom
node, pass `new Endpoint(rpcUrl)`. The class is available from
the same eager/lazy and ST/MT entry points as `MidenClient`. With a lazy entry,
await `MidenClient.ready()` before constructing WASM objects.

## Optional query results

`await rpc.getNullifierCommitHeight(nullifier, blockNum)` returns a commit
height or `undefined` when no commitment is found for the query.
`await rpc.getNoteScriptByRoot(scriptRoot)` returns a `NoteScript` or
`undefined` when the node has no script for that root. Both browser and
Node.js entries use `undefined` for these missing results; RPC errors reject
the Promise. Check `height !== undefined` rather than truthiness so a height
of `0` remains a valid number.

## Block headers with proofs and many nullifiers

`getBlockHeaderWithProof(blockNum)` returns a `BlockHeaderWithProof` with
`header()` and `mmrProof()` (free the wrapper once you have taken both);
`getBlockHeaderByNumber` returns the header alone.
`getNullifierCommitHeights(nullifiers, blockFrom)` looks up many nullifiers at
once and returns a `NullifierUpdate` for each one consumed from `blockFrom` to
the chain tip. Nullifiers not consumed in that range are left out. On the
browser entries the passed `Word`s are consumed. `client.chain` wraps both; see
[Chain data](./chain.md).

## Read block bodies and synchronize chain data

`getBlockByNumber(blockNum, includeProof?)` returns a `BlockWithProof`.
`header()` gives the block header and `blockBytes()` gives the signed block
in the Miden protocol's `SignedBlock` binary format, including the body and
validator signatures.
Pass `true` to request the execution proof alongside the block. The default
is `false`. `proofBytes()` returns `undefined` when the node supplies no proof,
including when it has yet to prove the block. When present, the bytes use the
Miden VM's `ExecutionProof` binary format. The combined decoded block and
proof response is limited to 16 MiB.

```typescript
const block = await rpc.getBlockByNumber(100, true);
const signedBlock = block.blockBytes();
const executionProof = block.proofBytes();
```

`syncChainMmr(currentBlockHeight, proven?)` takes the last block already
tracked by your MMR and returns a `ChainMmrInfo`. By default it targets the
committed tip. Pass `true` to target the latest proven block. Read the
reported range with `blockFrom()` and `blockTo()`, the target header with
`blockHeader()`, and the delta with `forest()` (the new leaf count) and
`delta()` (the ordered update words). `signaturesBytes()` gives the target
header's validator signatures in native Miden binary format. Use
`protocolConfig()` when the node supplies the target's protocol configuration.
When advancing, apply the delta with the current block already appended to
your MMR. The updated forest excludes the target header.

```typescript
const update = await rpc.syncChainMmr(100, true);
const forest = update.forest();
const delta = update.delta();
const targetHeader = update.blockHeader();
```

These calls return data reported by the connected node. For independent
authentication, verify the block and its validator signatures or execution
proof against trusted chain state, and verify the MMR update against your
trusted MMR and an authenticated target header before accepting it.

## Read account vault changes and node limits

`syncAccountVault(blockFrom, blockTo, accountId)` returns an
`AccountVaultInfo` over an inclusive range for a public account.
`chainTip()` and `blockNum()` give the observed tip and last processed
block. `vaultPatch()` gives an `AccountVaultPatch` merged across all pages.
Each entry is an absolute update or removal, with the last change for each
asset winning. A scan after genesis covers only changes in the requested
range. Keep `blockFrom` at or below `blockTo` and `blockTo` at or below
the node tip. The patch relies on trusting the node. Verify balances against
authenticated account state when needed. The call keeps the `AccountId`
reusable and leaves local state to your application.

```typescript
import { AccountId } from "@miden-sdk/miden-sdk";

const tip = (await rpc.getBlockHeaderByNumber()).blockNum();
const vault = await rpc.syncAccountVault(0, tip, AccountId.fromHex(accountIdHex));
const patch = vault.vaultPatch();
```

`getRpcLimits()` returns the node's `RpcLimits` for individual requests.
Its accessors are `noteIdsLimit()`, `nullifiersLimit()`, `accountIdsLimit()`,
`noteTagsLimit()`, and `vaultAssetsLimit()`. The client caches the limits
after the first successful query.

## Find consumed notes

`syncNullifiers(prefixes, blockFrom, blockTo)` returns every matching
`NullifierUpdate` in the inclusive block range. Each update exposes
`nullifier(): Word` and `blockNum(): number`. The SDK handles request chunking
and pagination; the caller keeps its own sync cursor.

Prefixes are copied before asynchronous work and duplicate values are scanned
once, without modifying the caller's array. On Node.js, use an
`ArrayBuffer`-backed `Uint16Array`. A `SharedArrayBuffer` backing store is rejected
during argument conversion, so invalid input may throw before returning a Promise.

Prefixes are unsigned 16-bit values, taken from the high 16 bits of the fourth
field element of a nullifier. Prefixes can match unrelated nullifiers, so
compare the full returned values with the notes you track:

```typescript
import { RpcClient, Word } from "@miden-sdk/miden-sdk";

async function findConsumedNotes(
  rpc: RpcClient,
  trackedNullifiers: Word[],
  blockFrom: number,
  blockTo: number,
) {
  const expected = new Set(trackedNullifiers.map((word) => word.toHex()));
  const prefixes = Uint16Array.from(
    trackedNullifiers.map((word) => Number(word.toU64s()[3] >> 48n)),
  );
  const updates = await rpc.syncNullifiers(prefixes, blockFrom, blockTo);
  return updates.filter((update) => expected.has(update.nullifier().toHex()));
}
```

`blockFrom` must be at most `blockTo`, and `blockTo` must not exceed the node's
chain tip. Use `(await rpc.getBlockHeaderByNumber()).blockNum()` to obtain the
current upper bound. An empty prefix array returns an empty array without
contacting the node. After processing a completed range, start the next range
at `blockTo + 1`.

## Find included transactions

`syncTransactions(blockFrom, blockTo, accountIds)` returns every matching
`RpcTransactionRecord` in the inclusive block range. Each record exposes
`id(): TransactionId`, `accountId(): AccountId` and `blockNum(): number`.
These records come from the node and are distinct from the `TransactionRecord`
objects a stateful client tracks locally. No local store is opened or updated.

The SDK scans duplicate account IDs once and handles account-list chunking and
all pagination, including pages with no matching transactions. `blockFrom` must
be at most `blockTo`, and `blockTo`
must not exceed the node's chain tip. An empty account list returns `[]` without
contacting the node; a reversed range rejects.

For confirmation, start at the admission chain tip returned by submission and
look for the exact transaction ID. The caller retains its own polling cursor;
`syncTransactions` scans the requested range once and does not wait for future
blocks. After a successful scan, advance to `blockTo + 1`. If a scan fails,
retry from the same cursor.

```typescript
import { AccountId, RpcClient } from "@miden-sdk/miden-sdk";

async function pollForInclusion(
  rpc: RpcClient,
  accountIdHex: string,
  txIdHex: string,
  admissionTip: number,
  timeoutMs = 60_000,
): Promise<number | undefined> {
  let cursor = admissionTip;
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    const tip = (await rpc.getBlockHeaderByNumber()).blockNum();
    if (cursor <= tip) {
      const records = await rpc.syncTransactions(
        cursor, tip, [AccountId.fromHex(accountIdHex)],
      );
      const included = records.find((record) => record.id().toHex() === txIdHex);
      if (included) return included.blockNum();
      cursor = tip + 1;
    }
    await new Promise((resolve) => setTimeout(resolve, 3_000));
  }
  return undefined; // Unconfirmed; the transaction may still be included later.
}
```

Use the canonical hex transaction ID returned by `TransactionId.toHex()`.
In the browser, `syncTransactions` consumes the `AccountId` wrappers even if it
rejects, so construct fresh wrappers from saved strings for each array entry,
poll or retry.
The example's timeout stops scheduling new scans; it does not cancel an RPC
already in flight. RPC errors propagate to the caller.

Treating a matching record as confirmation assumes trust in the configured
RPC node. The SDK checks that returned accounts were requested, but this
response does not independently prove inclusion in the canonical chain.
A polling timeout means **unconfirmed**, not failed.

## Submit a transaction proved elsewhere

Submission needs both a `ProvenTransaction` and its complete
`TransactionInputs`. The proof alone does not contain the private execution
inputs the validators need.

First fetch a `TransactionEncryptionKey` using your network's trusted genesis
commitment and a trusted block header. The SDK verifies the key's validator
attestation against that header and binds it to the genesis commitment. A
header fetched from the same untrusted RPC endpoint is not a trust anchor
unless your application independently validates it.

```typescript
import {
  BlockHeader,
  ProvenTransaction,
  RpcClient,
  TransactionInputs,
  Word,
} from "@miden-sdk/miden-sdk";

async function submitProvedTransaction(
  rpc: RpcClient,
  proof: ProvenTransaction,
  inputs: TransactionInputs,
  genesisCommitment: Word,
  trustedBlockHeader: BlockHeader,
): Promise<number> {
  const key = await rpc.getTransactionEncryptionKey(
    genesisCommitment,
    trustedBlockHeader,
  );
  return rpc.submitProvenTx(proof, inputs, key);
}
```

`submitProvenTx` seals the supplied inputs with the verified key before
sending them. It returns the node's chain tip at submission, **not** the block
in which the transaction committed. Keep the transaction ID and track
confirmation and local state in your application. For SDK-managed execution,
proving and local state updates, use the [transaction resource](transactions.md).

`TransactionInputs.fromTransactionResult(result)` extracts the inputs from
an existing SDK `TransactionResult`. For an external execution service,
deserialize its input payload with `TransactionInputs.deserialize(bytes)`.
The serialization formats are:

| Model | `serialize()` / `deserialize(bytes)` format |
| --- | --- |
| `ProvenTransaction` | Native Miden binary serialization. |
| `TransactionInputs` | `miden_objects::proto::transaction::TransactionInputs` protobuf encoding. |
| `ProposedBatch` | `miden_objects::proto::transaction::ProposedBatch` protobuf encoding. |
| `ProvenBatch` | `miden_objects::proto::transaction::ProvenBatch` protobuf encoding. |

Rust producers can convert each of the three protobuf models from its native
value and encode it with `prost::Message::encode_to_vec()`. These protobuf
payloads are not interchangeable with native `to_bytes()` serialization.

`RpcClient` does not cache the encryption key or retry submission after key
rotation. If the node rejects a retired key, fetch and verify the current key
before trying the submission again. The verified key exposes its identifier
through `keyId()`.

## Submit a proved batch

`submitProvenTxBatch` accepts a `ProvenBatch`, its matching `ProposedBatch`,
and one `TransactionInputs` per transaction, in exactly the proposal's order.
This is a batch proof produced by a batch prover, not an array of individually
proved transactions.

```typescript
import {
  ProposedBatch,
  ProvenBatch,
  RpcClient,
  TransactionEncryptionKey,
  TransactionInputs,
} from "@miden-sdk/miden-sdk";

async function submitProvedBatch(
  rpc: RpcClient,
  provenBatch: ProvenBatch,
  proposedBatch: ProposedBatch,
  transactionInputs: TransactionInputs[],
  key: TransactionEncryptionKey,
): Promise<number> {
  return rpc.submitProvenTxBatch(
    provenBatch,
    proposedBatch,
    transactionInputs,
    key,
  );
}
```

Deserialize the proposal and proof with `ProposedBatch.deserialize(bytes)` and
`ProvenBatch.deserialize(bytes)`. Proposal deserialization verifies its
transaction proofs and consistency; proven-batch deserialization checks its
structure. Submission checks that the proof matches the proposal and seals
the transaction inputs with the verified key.

The returned number is again the node's chain tip at submission, not a
commitment receipt. Local state updates, confirmation tracking and private
note delivery remain the caller's responsibility.

In the browser, the batch call consumes each `TransactionInputs` wrapper, even
when submission fails. Preserve `transactionInputs.map((inputs) =>
inputs.serialize())` before calling it and deserialize fresh wrappers for a
retry. The batch proof, proposal and key remain reusable. The single-transaction
call keeps all its arguments reusable.
