---
title: Network Notes
sidebar_position: 20
---

# Network Notes

A network note is a Public note carrying a `NetworkAccountTarget` attachment.
Once it lands on-chain, the targeted network account auto-consumes it — there's
no manual `consume` call on the recipient side. Build and submit one with a
custom consumption script:

```typescript
import { MidenClient } from "@miden-sdk/miden-sdk";

const client = await MidenClient.create({ feeFaucetId: FEE_FAUCET });

const req = await client.transactions.createNetworkNote({
  account: senderId,
  target: networkAccountId,
  script: myNoteScript, // or: recipient: myRecipient
  waitForConfirmation: true,
});

console.log(req.note.isNetworkNote()); // true
```

`createNetworkNote` builds the note (`Note.withAttachments` plus a
`NetworkAccountTarget` attachment), submits it as an own output note, and
returns `{ txId, note, result }`. Provide exactly one of `script` or
`recipient` — passing both, or neither, throws. Notes are always Public — the
attachment, not the tag, is what a network account matches on.

Pricing the note calls `estimate_note_fee` on the target, and that procedure applies the standards' default expiration delta, so the emitting transaction must be included within **20 blocks** of its reference block - about a minute at a three-second block interval. An expiration can only be lowered, never raised, so this cannot be widened. If proving is slow enough that the node rejects the submission as expired, sync first and then call `createNetworkNote` again: called again without a sync, it rebuilds against the same reference block and expires the same way.

## Targeting a network account

`target` accepts an account reference (hex/bech32 id or `AccountId`), or a
pre-built `NetworkAccountTarget` when you need control over the execution
hint:

```typescript
import { NetworkAccountTarget, NoteExecutionHint } from "@miden-sdk/miden-sdk";

const target = new NetworkAccountTarget(
  networkAccountId,
  NoteExecutionHint.always()
);

await client.transactions.createNetworkNote({
  account: senderId,
  target,
  recipient: myRecipient,
});
```

On the plain-reference form, `executionHint` defaults to `always`.

## Assets and extra attachments

`assets` locks one or more assets into the note; omit it for a zero-asset
note. `attachment` appends an extra payload after the required
`NetworkAccountTarget` — read every attachment back with `note.attachments()`:

```typescript
const { note } = await client.transactions.createNetworkNote({
  account: senderId,
  target: networkAccountId,
  script: myNoteScript,
  assets: [{ token: dagToken, amount: 100n }],
  attachment: [1n, 2n, 3n],
});

note.attachments(); // [NetworkAccountTarget attachment, extra payload]
```

## Who pays on a fee-charging chain

**The sender funds the consumption, at note-creation time.** This is the part
that surprises people: creating a network note is not free of the consuming
transaction's cost.

When the sender's transaction pays its own fee, `fee::pay_fee` first creates a
`FEE_SPONSORSHIP` note for every network output note the transaction emits. Each
one is priced by asking the *target* network account for its fee policy — the
`NoteScriptFee` it allowlisted for that note's script, denominated in the
target's `feeFaucetId` — and funded out of the sender's vault. The network
account collects that sponsorship note when it consumes the note, and uses it to
pay. Only a script the target priced at zero produces no sponsorship note.

Two consequences worth planning for:

- **The pricing is an FPI call into the target**, so the target account must be
  provisioned as a foreign account on the sender's transaction. It is made for
  every network output note before the price is known, so neither a zero-priced
  script nor a chain that charges no fees avoids it. `createNetworkNote`
  declares the target for you; if you build the note with `buildNetworkNote`,
  declare it yourself as shown in
  [Building without submitting](#building-without-submitting).
- **The sender's vault must cover the sponsorship**, not just its own fee. An
  underfunded sender aborts rather than emitting an unsponsored note, and a
  target whose fee policy is unset or unreachable aborts the same way.

`NoteScript.feeSponsorship()` is the script those notes carry, and
`AccountComponent.createNetworkAuthComponents` allowlists it at zero by default,
so charging for it is a deliberate act —
`new NoteScriptFee(NoteScript.feeSponsorship().root(), amount)`.

Every other standard note has a constructor too (`NoteScript.pauseConfig()`,
`NoteScript.ownerConfig()`, `NoteScript.upgrade()`, `NoteScript.txFee()` and the
rest). Each returns the note's script so you can read its root, to allowlist the
note on a network account or to recognize one. An account built with
`AccountComponent.createNetworkAuthComponents` allowlists only
`NETWORK_ACCOUNT_CONFIG`, `FEE_SPONSORSHIP` and `P2ID` by default; to have it
consume any other note, price that note's root in the allowlist, for example
`new NoteScriptFee(NoteScript.pauseConfig().root(), fee)`.

Who may consume a note depends on the note:

- The `*Config()` notes (`networkAccountConfig()` included) and `upgrade()` run
  only on the account their `NetworkAccountTarget` attachment names, from a
  public note. Allowlisting is not enough on its own: the account must also
  install the components the note drives, for `pauseConfig()` `PausableManager`,
  `Pausable` and `Authority`. `createNetworkAuthComponents` installs only the
  auth component, the wallet and the fee policy, so build those components from
  compiled packages as custom `AccountComponent`s
  (`AccountComponent.fromPackage`). `constantFeePolicyConfig()` also needs its
  own root already allowlisted and priced on the account.
- `p2id()` and `p2ide()` send their assets to the accounts named in note
  storage, and their scripts check no attachment. A network account
  auto-consumes one only when the note also carries a `NetworkAccountTarget`
  naming that account (P2ID is allowlisted by default; P2IDE must be priced).
- `mint()` and `burn()` act on the faucet named by the asset: its
  `mint_and_send` or `receive_and_burn` decides who may consume them. Their
  standard builders attach a `NetworkAccountTarget` naming the faucet when the
  faucet is public, so the network can route the note, and a network faucet
  allowlists and prices their roots.
- `txFee()`, `swap()`, `pswap()` and `feeSponsorship()` can be consumed by any
  account.

## Fee sponsorship notes

Create a standard fee-sponsorship note with the standalone
`createFeeSponsorshipNote` helper (or `Note.createFeeSponsorshipNote`) to fund a
supported feature note (`BURN`, `CLAIM`, `B2AGG`, etc.) consumed by a public
network account:

```typescript
import {
  FeeSponsorshipNote,
  FungibleAsset,
  Note,
  createFeeSponsorshipNote,
} from "@miden-sdk/miden-sdk";

// `to` must be a public account so the note routes as a network note.
// `reclaimer` defaults to `from`; omit `reclaimAfter` to disable reclaim,
// or pass a positive 32-bit integer (> 0; 0 is rejected).
const sponsorship = createFeeSponsorshipNote({
  from: sponsorAccountId,
  to: targetNetworkAccountId,
  featureNoteId: featureNote.id(),
  asset: new FungibleAsset(feeFaucetId, 1_000n),
  reclaimer: reclaimerAccountId, // optional; AccountId instances are cloned
  reclaimAfter: 100, // optional positive 32-bit block height (> 0)
});

// Low-level WASM builder (same behavior, except passing an AccountId as
// `reclaimer` in browser WASM consumes that handle even on error).
const rawSponsorship = Note.createFeeSponsorshipNote(
  sponsorAccountId,
  targetNetworkAccountId,
  featureNote.id(),
  new FungibleAsset(feeFaucetId, 1_000n),
  undefined, // reclaimer (defaults to sender)
  undefined // reclaimHeight (omit/undefined to disable; 0 is rejected)
);

const decoded = FeeSponsorshipNote.tryFromNote(sponsorship);
decoded.featureNoteId(); // NoteId bound to this sponsorship
decoded.sender(); // AccountId
decoded.reclaimer(); // AccountId (defaults to sender)
decoded.reclaimHeight(); // number | undefined
decoded.asset(); // FungibleAsset
decoded.tag(); // NoteTag targeting `to`
decoded.serialNumber(); // Word
decoded.intoNote(); // Note
```

Binding `featureNoteId` lets whoever consumes that feature note claim the
sponsorship in the same transaction. Prefer standalone
`createFeeSponsorshipNote` when passing an `AccountId` instance for `reclaimer`:
it clones `AccountId` inputs before calling `Note.createFeeSponsorshipNote`,
whereas the low-level WASM method consumes a passed `reclaimer` `AccountId` in
browser WASM.

## Creating a network account

A network account is a **public** account carrying the network-account auth
component, whose note-script allowlist tells the node which notes the account
may auto-consume:

```typescript
import {
  AccountBuilder,
  AccountComponent,
  AccountStorageMode,
  NoteScriptFee,
} from "@miden-sdk/miden-sdk";

// Reuse the same compiled note script when building the network note, so
// the allowlisted root matches.
//
// Each allowed script carries the fee charged to consume it, denominated in
// the chain's fee asset. A zero price is valid.
//
// The fee faucet must be the chain's own, the one `client.protocolConfig()`
// names. The node refuses to run network transactions for an account whose
// fee asset differs from the chain's protocol configuration, and nothing
// reports it to the client: the account's notes are simply never consumed.
const feeFaucetId = await client.feeFaucetId();
const components = AccountComponent.createNetworkAuthComponents(
  [new NoteScriptFee(noteScript.root(), 0n)],
  feeFaucetId
);

const builder = new AccountBuilder(seed)
  .storageMode(AccountStorageMode.public())
  .withComponent(myComponent);
// `createNetworkAuthComponents` returns the auth component together with the
// components backing its fee policy; install all of them.
for (const component of components) builder.withComponent(component);
const { account } = builder.build();

await client.accounts.insert({ account });

// Deploying needs an effect. Since 0.17 the auth component asserts the
// transaction consumed an input note, created an output note, or changed the
// account state BEFORE it pays the fee, so an empty transaction aborts with
// `network account transactions must have an effect before fee payment`.
// Consuming a note whose script the account allowlists is the cheapest one.
//
// The bare builder is still right here on the fee side: the network-account
// auth component pays from the chain's native conversion info rather than the
// transaction's auth args, so there is nothing to attach. See "Which accounts
// read conversion info" in the transactions guide.
// `allowlistedNoteId` is a note already sent to the account whose script root
// is in the allowlist above.
await client.transactions.consume({ account, notes: [allowlistedNoteId] });
```

The allowlist must be non-empty (`createNetworkAuthComponents([], ...)` throws).
Each entry prices its own script, so an allowlisted script can never be left
unpriced, which would abort the account's fee estimation rather than defaulting
to free. The canonical expiration transaction script is always allowlisted,
since the node attaches it to every network transaction; any other transaction
script is forbidden unless its root (`TransactionScript.root()`) is allowlisted
via the optional third argument — only allowlist scripts whose effect is safe
for every possible input, since a root pins the code but not the
submitter-controlled arguments.

## Detecting a network account

`account.isNetworkAccount()` reports whether an account carries the allowlist
slot; `account.networkNoteAllowlist()` returns the allowed note-script roots
(`Word[]`), or `undefined` for non-network accounts.

## Building without submitting

The standalone `buildNetworkNote(opts)` takes the same options and builds the
same `Note` without submitting, for when you need to inspect it or hold onto it
first. Its caller then owns what `createNetworkNote` does for you: since 0.17
the kernel prices a network note by calling the target account, so the
transaction that emits the note must declare that account as a foreign
account, on a fee-free chain too. Build the request with the fee-aware builder
(which also declares a fee conversion salt where the sender needs one) and
submit it with `client.transactions.submit`, as `createNetworkNote` does:

```typescript
import {
  AccountStorageRequirements,
  ForeignAccount,
  ForeignAccountArray,
  NoteArray,
  buildNetworkNote,
} from "@miden-sdk/miden-sdk";

const note = buildNetworkNote({
  account: senderId,
  target: networkAccountId,
  script: myNoteScript,
});

const outputs = new NoteArray();
outputs.push(note);
const targets = new ForeignAccountArray();
targets.push(
  ForeignAccount.public(networkAccountId, new AccountStorageRequirements())
);
const request = (await client.feeAwareTransactionRequestBuilder(senderId))
  .withOwnOutputNotes(outputs)
  .withForeignAccounts(targets)
  .build();
await client.transactions.submit(senderId, request);
```

Pricing the note also applies the standards' default expiration delta, so the
transaction must be included within 20 blocks of its reference block. If the
node rejects it as expired, sync first, then build the request again from new
`NoteArray` and `ForeignAccountArray` instances (the builder takes both by
value) and submit it again.

## See also

- [Transactions](./transactions.md) — general transaction submission and batching.
