import Dexie from "dexie";
import * as semver from "semver";
import { logWebStoreError } from "./utils.js";
export const CLIENT_VERSION_SETTING_KEY = "clientVersion";
/**
 * `clientConfig` key of a store seeded at or after the protocol 1.0 cutover (version 17). Import
 * refuses a dump without it.
 */
export const PROTOCOL_V1_STAMP_KEY = "protocolV1";
/**
 * `clientConfig` key rotated on every `forceImportStore` so live stores detect a same-count
 * replacement dump written by another client or worker.
 */
export const CODE_REGISTRY_EPOCH_KEY = "codeRegistryEpoch";
/** Mirrors `PswapLineageState::Active`, originally defined in miden-client. */
export const PSWAP_STATE_ACTIVE = 0;
/**
 * The threshold of the v8 cutover: a store stamped below it, a prerelease of it included, or not
 * stamped at all holds data from networks that no longer exist, so that upgrade clears it once.
 * Raising it clears nothing that already ran v8. A later release that genuinely cannot migrate
 * older data adds a new Dexie version with a clear-and-reseed upgrade, which is the only way a
 * store is ever cleared. Version 17 is one, for protocol 1.0.
 */
export const MIGRATION_BASELINE = "0.17.0";
// How long the pre-open newer-store check waits on indexedDB.databases() before leaving the
// refusal to the ready hook.
const DATABASES_PROBE_TIMEOUT_MS = 1000;
/** The client-scope setting a 0.17.1 client queued undelivered private notes under. */
export const NOTE_TRANSPORT_OUTBOX_SETTING_KEY = "note_transport_outbox";
/** The client-scope setting the client caches the node's RPC limits under. */
export const RPC_LIMITS_SETTING_KEY = "rpc_limits";
/** Mirrors `StorageSlotType::Map`, originally defined in miden-protocol. */
export const STORAGE_SLOT_TYPE_MAP = 1;
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();
const kindByName = new Map([
    ["QuotaExceededError", "quota"],
    ["UnknownError", "io"],
    ["SecurityError", "unavailable"],
    ["InvalidStateError", "unavailable"],
    ["MissingAPIError", "unavailable"],
]);
function storageFailure(phase, error) {
    const seen = new WeakSet();
    while (error && typeof error === "object" && !seen.has(error)) {
        seen.add(error);
        const name = error.name;
        if (typeof name === "string") {
            const kind = kindByName.get(name);
            if (kind)
                return { phase, kind, errorName: name };
        }
        error = error.inner;
    }
    return undefined;
}
function notify(policies, failure) {
    if (!policies)
        return;
    for (const { onFailure } of policies) {
        try {
            void Promise.resolve(onFailure?.({ ...failure })).catch(() => { });
        }
        catch {
            // A notification cannot replace the original IndexedDB error.
        }
    }
}
function reportOpenFailure(policies, error) {
    const failure = storageFailure("open", error);
    if (failure)
        notify(policies, failure);
}
function installStoragePolicy(db, policies, isRegistered) {
    db.use({
        stack: "dbcore",
        name: "miden-storage-policy",
        create: (downlevel) => ({
            ...downlevel,
            transaction(stores, mode, options) {
                const active = policies();
                if (!active?.size)
                    return downlevel.transaction(stores, mode, options);
                const durabilities = Array.from(active.values(), ({ durability }) => durability);
                const durability = ["strict", "default", "relaxed"].find((value) => durabilities.includes(value));
                const requestPhase = mode === "readonly" ? "read" : "write";
                // The open operation reports initialization failures.
                const reportTransactions = isRegistered();
                let reported = false;
                const report = (phase, error) => {
                    if (!reportTransactions || reported)
                        return;
                    const failure = storageFailure(phase, error);
                    if (!failure)
                        return;
                    reported = true;
                    notify(policies()?.values(), failure);
                };
                let transaction;
                try {
                    transaction = downlevel.transaction(stores, mode, durability && mode === "readwrite"
                        ? { ...options, durability }
                        : options);
                }
                catch (error) {
                    report(requestPhase, error);
                    throw error;
                }
                if (!reportTransactions)
                    return transaction;
                // Dexie stops request errors at their target.
                transaction.addEventListener("error", (event) => report(requestPhase, event.target?.error), { capture: true });
                transaction.addEventListener("abort", () => report(requestPhase === "read" ? "read" : "commit", transaction.error));
                return transaction;
            },
        }),
    });
}
// Since we can't have a pointer to a JS Object from rust, we'll
// use this instead to keep track of open DBs. A client can have
// a DB for mainnet, devnet, testnet or a custom one, so this should be ok.
// Each name has one connection, held by every live Rust `IdxdbStore` on it.
const databaseRegistry = new Map();
const pendingOpens = new Map();
const storagePolicies = new Map();
let nextStorageHolder = 0;
function removeStoragePolicy(network, holder) {
    const policies = storagePolicies.get(network);
    if (!policies?.delete(holder))
        return false;
    if (!policies.size)
        storagePolicies.delete(network);
    return true;
}
/**
 * Get a database instance from the registry by its ID.
 * Throws if the database hasn't been opened yet.
 */
export function getDatabase(dbId) {
    const entry = databaseRegistry.get(dbId);
    if (!entry) {
        throw new Error(`Database not found for id: ${dbId}. Call openDatabase first.`);
    }
    return entry.db;
}
/**
 * Releases one holder of the database registered for `network`, closing and
 * unregistering it when the last holder is gone. No-op for an unknown name.
 */
export function closeDatabase(network, holder) {
    if (holder !== undefined && !removeStoragePolicy(network, holder))
        return;
    const entry = databaseRegistry.get(network);
    if (!entry) {
        return;
    }
    entry.holders -= 1;
    if (entry.holders > 0) {
        return;
    }
    entry.db.dexie.close();
    databaseRegistry.delete(network);
}
export async function openDatabaseWithOptions(network, clientVersion, options) {
    const holder = String(++nextStorageHolder);
    let policies = storagePolicies.get(network);
    if (!policies) {
        policies = new Map();
        storagePolicies.set(network, policies);
    }
    policies.set(holder, options);
    try {
        await openDatabase(network, clientVersion);
        return holder;
    }
    catch (error) {
        removeStoragePolicy(network, holder);
        throw error;
    }
}
/**
 * Opens the database for `network`, or joins the connection already open or
 * opening under that name, and counts the caller as one holder until it calls
 * `closeDatabase`. Returns the database ID (network name) which can be used to
 * retrieve the database later.
 */
export async function openDatabase(network, clientVersion) {
    const registered = databaseRegistry.get(network);
    if (registered?.db.dexie.isOpen()) {
        registered.holders += 1;
        return network;
    }
    let pending = pendingOpens.get(network);
    if (!pending) {
        pending = { holders: 0, opened: Promise.resolve() };
        pendingOpens.set(network, pending);
        pending.opened = openAndRegister(network, clientVersion, pending);
    }
    pending.holders += 1;
    await pending.opened;
    return network;
}
// Registers the connection and counts its waiting holders in one turn, so a
// close landing in between cannot release it under them. An entry it replaces
// was closed elsewhere, and that entry's holders now hold this connection.
async function openAndRegister(network, clientVersion, pending) {
    const db = new MidenDatabase(network);
    try {
        const success = await db.open(clientVersion);
        /* v8 ignore next 3 - open() only returns false after logWebStoreError re-throws, so !success is unreachable */
        if (!success) {
            throw new Error(`Failed to open IndexedDB database: ${network}`);
        }
    }
    catch (err) {
        db.dexie.close();
        throw err;
    }
    finally {
        pendingOpens.delete(network);
    }
    const replaced = databaseRegistry.get(network);
    replaced?.db.dexie.close();
    databaseRegistry.set(network, {
        db,
        holders: (replaced?.holders ?? 0) + pending.holders,
    });
}
export var Table;
(function (Table) {
    Table["AccountCode"] = "accountCode";
    Table["LatestAccountStorage"] = "latestAccountStorage";
    Table["HistoricalAccountStorage"] = "historicalAccountStorage";
    Table["LatestAccountAssets"] = "latestAccountAssets";
    Table["HistoricalAccountAssets"] = "historicalAccountAssets";
    Table["LatestStorageMapEntries"] = "latestStorageMapEntries";
    Table["HistoricalStorageMapEntries"] = "historicalStorageMapEntries";
    Table["AccountAuth"] = "accountAuth";
    Table["AccountKeyMapping"] = "accountKeyMapping";
    Table["LatestAccountHeaders"] = "latestAccountHeaders";
    Table["HistoricalAccountHeaders"] = "historicalAccountHeaders";
    Table["Addresses"] = "addresses";
    Table["Transactions"] = "transactions";
    Table["TransactionScripts"] = "transactionScripts";
    Table["InputNotes"] = "inputNotes";
    Table["OutputNotes"] = "outputNotes";
    Table["NotesScripts"] = "notesScripts";
    Table["BlockchainCheckpoint"] = "blockchainCheckpoint";
    Table["BlockHeaders"] = "blockHeaders";
    Table["PartialBlockchainNodes"] = "partialBlockchainNodes";
    Table["Tags"] = "tags";
    Table["ForeignAccountCode"] = "foreignAccountCode";
    Table["Settings"] = "settings";
    Table["AccountWitnesses"] = "accountWitnesses";
    Table["ClientConfig"] = "clientConfig";
    Table["UserSettings"] = "userSettings";
    Table["PswapLineages"] = "pswapLineages";
    Table["ChainAnchors"] = "chainAnchors";
    Table["TransactionLogs"] = "transactionLogs";
    Table["CodeMastForests"] = "codeMastForests";
    Table["CodeProcedures"] = "codeProcedures";
})(Table || (Table = {}));
/** Scope of a row of the `settings` table, which version 14 removes. The upgrades before it read
 *  it. */
export const SETTING_SCOPE_CLIENT = 0;
export const SETTING_SCOPE_USER = 1;
function indexes(...items) {
    return items.join(",");
}
// The client version is client bookkeeping, so it lives in `clientConfig`, which the
// user-facing settings API never reaches.
export async function readClientVersion(clientConfig) {
    const record = await clientConfig.get(CLIENT_VERSION_SETTING_KEY);
    return record ? textDecoder.decode(record.value) : null;
}
/**
 * Splits the rows of the `settings` table, which version 14 removes, into the rows of the tables
 * that replace it. The user rows go to `userSettings`. Of the client rows, only the client
 * version goes to `clientConfig`: that table holds protobuf messages, and the other client rows
 * of `settings`, the protocol configurations included, hold the `Serializable` encoding.
 */
function splitLegacySettings(rows) {
    const keyValue = ({ key, value }) => ({ key, value });
    return {
        userSettings: rows
            .filter((row) => row.scope === SETTING_SCOPE_USER)
            .map(keyValue),
        clientConfig: rows
            .filter((row) => row.scope === SETTING_SCOPE_CLIENT &&
            row.key === CLIENT_VERSION_SETTING_KEY)
            .map(keyValue),
    };
}
// What a store held before its first sync while `blockchainCheckpoint` existed: the chain
// checkpoint at the genesis block. Only the v8 cutover writes it; version 16 drops the table.
function seedFreshStore(tx) {
    return tx
        .table(Table.BlockchainCheckpoint)
        .put({ id: 1, blockNum: 0, partialBlockchainPeaks: new Uint8Array() });
}
/**
 * The rows of `chainAnchors` for a store whose `blockchainCheckpoint` table, which version 16
 * removes, held `checkpoint`: the genesis anchor and the anchor of the checkpoint.
 */
function anchorsFromCheckpoint(checkpoint) {
    const anchors = [{ blockNum: 0, peaks: new Uint8Array() }];
    if (checkpoint) {
        const anchor = {
            blockNum: checkpoint.blockNum,
            peaks: checkpoint.partialBlockchainPeaks,
        };
        if (anchor.blockNum === 0) {
            anchors[0] = anchor;
        }
        else {
            anchors.push(anchor);
        }
    }
    return anchors;
}
// The upgrade of the v8 cutover. A store stamped below `threshold` (a prerelease of it included)
// or not stamped has every table cleared and is seeded as a fresh store; a stamp that is not valid
// semver keeps it. Clearing inside the versionchange transaction makes it atomic, and IndexedDB
// runs one at a time across tabs and workers, so a context opening the store meanwhile waits and
// then finds it upgraded. A fresh database runs no upgrade callbacks.
// It reads the stamp from `settings` and seeds `blockchainCheckpoint`, which versions 14 and 16
// drop, so a later version cannot use it: a later cutover clears like `clearStoreForProtocolV1`.
function clearStoreStampedBelow(threshold) {
    return async (tx) => {
        // Until version 13 moves it to `clientConfig`, the stamp is a client row of `settings`.
        const record = await tx
            .table(Table.Settings)
            .get([SETTING_SCOPE_CLIENT, CLIENT_VERSION_SETTING_KEY]);
        const stamp = record ? textDecoder.decode(record.value) : null;
        if (stamp !== null &&
            !(semver.valid(stamp) && semver.lt(stamp, threshold))) {
            return;
        }
        await clearEveryTable(tx, stamp === null
            ? "it has no client version stamp."
            : `it was written by client ${stamp}, older than ${threshold}.`);
        await seedFreshStore(tx);
    };
}
async function clearEveryTable(tx, reason) {
    console.warn(`Clearing IndexedDB store ${tx.db.name}: ${reason}`);
    // A table a later version adds does not exist yet at this step, and one an earlier version
    // dropped does not exist any more.
    const tables = Object.values(Table).filter((name) => tx.idbtrans.db.objectStoreNames.contains(name));
    await Promise.all(tables.map((name) => tx.table(name).clear()));
}
// Protocol 1.0 runs on new networks and changed the encoding of the block headers, so every store
// that reaches this upgrade is cleared and seeded, whatever its stamp: the last release before the
// cutover and the first build after it stamp the same client version.
async function clearStoreForProtocolV1(tx) {
    await clearEveryTable(tx, "it was written before protocol 1.0.");
    await seedProtocolV1Store(tx);
}
// What a fresh store holds: the genesis anchor and the protocol 1.0 stamp.
function seedProtocolV1Store(tx) {
    return Promise.all([
        tx.chainAnchors.put({ blockNum: 0, peaks: new Uint8Array() }),
        tx.clientConfig.put({
            key: PROTOCOL_V1_STAMP_KEY,
            value: textEncoder.encode("1"),
        }),
    ]);
}
// Dexie keeps version N natively as N * 10, plus one for each schema patch it applies. Dexie may
// have patched the store's schema before the ready hook runs, so the message only promises that
// nothing was deleted.
function refuseNewerStore(name, nativeVersion, verno) {
    const storeVersion = Math.floor(nativeVersion / 10);
    if (storeVersion > verno) {
        throw new Error(`IndexedDB store "${name}" was written by a newer Miden client (schema version ` +
            `${storeVersion}; this client reads up to ${verno}). Nothing was deleted. Upgrade the ` +
            `Miden SDK to open it, or clear this site's data to start over.`);
    }
}
/** V1 baseline schema. Never modify it: every schema change goes through a new version block.
 *  Exported for migration tests, which seed a physical v1 database before opening it with the
 *  current version chain. */
export const V1_STORES = {
    [Table.AccountCode]: indexes("root"),
    [Table.LatestAccountStorage]: indexes("[accountId+slotName]", "accountId"),
    [Table.HistoricalAccountStorage]: indexes("[accountId+replacedAtNonce+slotName]", "accountId", "[accountId+replacedAtNonce]"),
    [Table.LatestStorageMapEntries]: indexes("[accountId+slotName+key]", "accountId", "[accountId+slotName]"),
    [Table.HistoricalStorageMapEntries]: indexes("[accountId+replacedAtNonce+slotName+key]", "accountId", "[accountId+replacedAtNonce]"),
    [Table.LatestAccountAssets]: indexes("[accountId+vaultKey]", "accountId"),
    [Table.HistoricalAccountAssets]: indexes("[accountId+replacedAtNonce+vaultKey]", "accountId", "[accountId+replacedAtNonce]"),
    [Table.AccountAuth]: indexes("pubKeyCommitmentHex"),
    [Table.AccountKeyMapping]: indexes("[accountIdHex+pubKeyCommitmentHex]", "accountIdHex", "pubKeyCommitmentHex"),
    [Table.LatestAccountHeaders]: indexes("&id", "accountCommitment"),
    [Table.HistoricalAccountHeaders]: indexes("&accountCommitment", "id", "[id+replacedAtNonce]"),
    [Table.Addresses]: indexes("address", "id"),
    [Table.Transactions]: indexes("id", "statusVariant"),
    [Table.TransactionScripts]: indexes("scriptRoot"),
    [Table.InputNotes]: indexes("detailsCommitment", "noteId", "nullifier", "scriptRoot", "stateDiscriminant", "[consumedBlockHeight+consumedTxOrder+noteId]"),
    [Table.OutputNotes]: indexes("detailsCommitment", "noteId", "recipientDigest", "stateDiscriminant", "nullifier"),
    [Table.NotesScripts]: indexes("scriptRoot"),
    [Table.BlockchainCheckpoint]: indexes("id"),
    [Table.BlockHeaders]: indexes("blockNum", "hasClientNotes"),
    [Table.PartialBlockchainNodes]: indexes("id"),
    [Table.Tags]: indexes("id++", "tag", "sourceNoteId", "sourceAccountId"),
    [Table.ForeignAccountCode]: indexes("accountId"),
    [Table.Settings]: indexes("key"),
};
export class MidenDatabase {
    dexie;
    // The version of the client running in this realm, as passed to `open`; empty when it was
    // opened without one. A store's stamp records the last opener, so an import compares with this.
    clientVersion = "";
    accountCodes;
    latestAccountStorages;
    historicalAccountStorages;
    latestStorageMapEntries;
    historicalStorageMapEntries;
    latestAccountAssets;
    historicalAccountAssets;
    accountAuths;
    accountKeyMappings;
    latestAccountHeaders;
    historicalAccountHeaders;
    addresses;
    transactions;
    transactionScripts;
    transactionLogs;
    inputNotes;
    outputNotes;
    notesScripts;
    chainAnchors;
    blockHeaders;
    partialBlockchainNodes;
    tags;
    foreignAccountCode;
    accountWitnesses;
    clientConfig;
    userSettings;
    pswapLineages;
    codeMastForests;
    codeProcedures;
    constructor(network) {
        this.dexie = new Dexie(network);
        installStoragePolicy(this.dexie, () => storagePolicies.get(network), () => databaseRegistry.get(network)?.db === this);
        // --- Schema versioning ---
        //
        // A store survives client upgrades, so every change to a table's shape or to a stored
        // value's encoding ships here as a new version (see the policy above ensureClientVersion).
        //
        // v1 is the baseline schema. To add a migration:
        //   1. Add a .version(N+1).stores({...}).upgrade(tx => {...}) block below.
        //      Only list tables whose indexes changed; Dexie carries forward the rest.
        //   2. Update TypeScript interfaces and the Table enum if needed.
        //   3. Add a migration test in schema.test.ts.
        //   4. Run `pnpm build` and `pnpm test`.
        //
        // The version number is a simple incrementing integer, not the client semver.
        // Use a comment to note which client version introduced the change.
        //
        // Example — adding a `createdAt` field with an index to accounts:
        //
        //   // v2: Add createdAt to accounts (client v0.7.0)
        //   this.dexie.version(2).stores({
        //       accounts: indexes("&accountCommitment", "id", ..., "createdAt"),
        //   }).upgrade(tx => {
        //       return tx.table("accounts").toCollection().modify(account => {
        //           account.createdAt = 0;
        //       });
        //   });
        //
        // Tips:
        //   - Index-only changes: omit .upgrade(). Dexie creates indexes automatically.
        //   - New table: just include it in .stores(). It starts empty.
        //   - Remove a table: set it to null, e.g. `oldTable: null`.
        //   - Never modify a previous version block. Always add a new one.
        //
        // Note: The `populate` hook (below the version blocks) only fires on
        // first database creation, NOT during upgrades.
        //
        // Version blocks exist below, so V1_STORES is frozen. Never modify it; add a new version
        // block instead.
        this.dexie.version(1).stores(V1_STORES);
        // v2 (miden-client 0.15.4): prune note tags leaked by output-note
        // registration. Mirrors sqlite-store migration
        // `0002_prune_output_note_tags.sql`. Clients built against miden-client
        // < 0.15.4 registered a `Note`-sourced tag for every output note a
        // transaction created, but sync cleanup only removes tags of committed
        // *input* notes — leaking one `tags` row per created note. The client no
        // longer registers those tags; this upgrade deletes the rows already
        // leaked. A tag is kept while an inclusion-pending input note
        // (Expected = 0, Unverified = 1 — the mirror of
        // `InputNoteRecord::is_inclusion_pending`) still needs it.
        this.dexie
            .version(2)
            .stores({})
            .upgrade(async (tx) => {
            const outputNoteCommitments = new Set(await tx.outputNotes.toCollection().primaryKeys());
            if (outputNoteCommitments.size === 0) {
                return;
            }
            const pendingInputNoteCommitments = new Set(await tx.inputNotes
                .where("stateDiscriminant")
                .anyOf([0, 1])
                .primaryKeys());
            await tx.tags
                .filter((tag) => !!tag.sourceNoteId &&
                outputNoteCommitments.has(tag.sourceNoteId) &&
                !pendingInputNoteCommitments.has(tag.sourceNoteId))
                .delete();
        });
        // v3 (miden-client 0.16.0-rc.4): key the input-note consumption index by
        // `detailsCommitment` instead of `noteId`, so the seek in
        // `Store::get_input_note_after` compares the values an `InputNoteCursor`
        // carries and needs no lookup of the cursor's own note. Index-only, so
        // Dexie rebuilds it without an upgrade hook.
        this.dexie.version(3).stores({
            [Table.InputNotes]: indexes("detailsCommitment", "noteId", "nullifier", "scriptRoot", "stateDiscriminant", "[consumedBlockHeight+consumedTxOrder+detailsCommitment]"),
        });
        // v4/v5 (miden-client 0.16.0-rc.4): `settings` is keyed by `[scope+key]`. A primary key
        // cannot change in place, hence the drop and the recreate; the rows it held are cached
        // values the client re-fetches. The client version stamp goes with them, which the v8
        // cutover reads as a store older than MIGRATION_BASELINE.
        this.dexie.version(4).stores({ [Table.Settings]: null });
        this.dexie.version(5).stores({
            [Table.Settings]: indexes("[scope+key]", "scope"),
        });
        // v6: accounts whose witness the sync keeps fresh. The witness column is null until the
        // first refresh.
        this.dexie.version(6).stores({
            [Table.AccountWitnesses]: indexes("&accountId"),
        });
        // v7 (miden-client 0.17.2): the client keeps no private-note relay queue, so a queue row a
        // 0.17.1 client left behind would never be read or cleared. Mirrors sqlite-store migration
        // `0002_drop_note_transport_outbox.sql`; a user-scope row of the same name is untouched.
        this.dexie
            .version(7)
            .stores({})
            .upgrade((tx) => tx
            .table(Table.Settings)
            .delete([SETTING_SCOPE_CLIENT, NOTE_TRANSPORT_OUTBOX_SETTING_KEY]));
        // v8 (miden-client 0.17.4): the one clear on the move from resets to migrations. Every store
        // a 0.17.0 or later client stamped is kept.
        this.dexie
            .version(8)
            .stores({})
            .upgrade(clearStoreStampedBelow(MIGRATION_BASELINE));
        // v9 (miden-client 0.18.0): RpcLimits gained a field, so 0.18 cannot read the limits a 0.17
        // client cached. The client fetches them from the node again when the row is missing.
        this.dexie
            .version(9)
            .stores({})
            .upgrade((tx) => tx
            .table(Table.Settings)
            .delete([SETTING_SCOPE_CLIENT, RPC_LIMITS_SETTING_KEY]));
        // v10 (#525): prune note-source tags whose notes are no longer inclusion-pending.
        // Sync used to delete note-source tags only for committed input notes, so a
        // note that went expected -> consumed during catch-up (common for fast-filled
        // PSWAP orders) left its tag row forever and the account kept tracking the
        // shared pair tag. sqlite-store already deletes once `!is_inclusion_pending`.
        // This upgrade cleans already-leaked rows; sync now matches that rule going
        // forward. Keep a tag while an Expected (0) or Unverified (1) input note
        // still needs it; leave account/subscription sourced tags alone.
        this.dexie
            .version(10)
            .stores({})
            .upgrade(async (tx) => {
            const pendingInputNoteCommitments = new Set(await tx.inputNotes
                .where("stateDiscriminant")
                .anyOf([0, 1])
                .primaryKeys());
            await tx.tags
                .filter((tag) => !!tag.sourceNoteId &&
                !pendingInputNoteCommitments.has(tag.sourceNoteId))
                .delete();
        });
        // v11 (#267): index-only, so Dexie builds it without an upgrade hook. Serves the
        // key-only unspent-nullifier read; a row without a nullifier is left out of the index.
        this.dexie.version(11).stores({
            [Table.InputNotes]: indexes("detailsCommitment", "noteId", "nullifier", "scriptRoot", "stateDiscriminant", "[consumedBlockHeight+consumedTxOrder+detailsCommitment]", "[stateDiscriminant+nullifier]"),
        });
        // v12 (#267): index-only, so Dexie builds them without an upgrade hook. The consumer-first
        // consumption index replaces the v11 one, which no read uses any more (a note with no
        // consumer is left out of it). `codeRoot` lets account-history pruning ask whether a root is
        // still referenced instead of scanning three tables; `[tag+sourceNoteId+sourceAccountId]`
        // serves the exact tag lookup.
        this.dexie.version(12).stores({
            [Table.InputNotes]: indexes("detailsCommitment", "noteId", "nullifier", "scriptRoot", "stateDiscriminant", "[consumerAccountId+consumedBlockHeight+consumedTxOrder+detailsCommitment]", "[stateDiscriminant+nullifier]"),
            [Table.LatestAccountHeaders]: indexes("&id", "accountCommitment", "codeRoot"),
            [Table.HistoricalAccountHeaders]: indexes("&accountCommitment", "id", "[id+replacedAtNonce]", "codeRoot"),
            [Table.ForeignAccountCode]: indexes("accountId", "codeRoot"),
            [Table.Tags]: indexes("id++", "tag", "sourceNoteId", "sourceAccountId", "[tag+sourceNoteId+sourceAccountId]"),
        });
        // v13 (first miden-client after 0.18): split `settings`, as the SQLite store does. The user
        // rows move to `userSettings`. Of the client rows, only the client version moves to
        // `clientConfig`. The client fetches or rebuilds the other client rows again: it fetches the
        // protocol configuration of the genesis block when the store does not have it, and a sync
        // delivers a later one when the configuration changes. The PSWAP rows are dropped, and PSWAP
        // lineages get a store of their own.
        this.dexie
            .version(13)
            .stores({
            [Table.ClientConfig]: indexes("key"),
            [Table.UserSettings]: indexes("key"),
            [Table.PswapLineages]: indexes("orderId", "creatorAccountId", "[state+currentTipNoteId]"),
        })
            .upgrade(async (tx) => {
            const rows = (await tx.table(Table.Settings).toArray());
            const { userSettings, clientConfig } = splitLegacySettings(rows);
            await tx.userSettings.bulkPut(userSettings);
            await tx.clientConfig.bulkPut(clientConfig);
        });
        // v14: drop `settings`, after v13 copied the rows that it keeps.
        this.dexie.version(14).stores({ [Table.Settings]: null });
        // v15: keep the chain MMR peaks of every sync height, as the SQLite
        // `chain_anchors` table does. `blockchainCheckpoint` held one row with the peaks at the
        // current sync height. That row moves to `chainAnchors`, keyed by block number, next to the
        // genesis row that every store has. The sync height is the highest block number in the table.
        this.dexie
            .version(15)
            .stores({ [Table.ChainAnchors]: indexes("blockNum") })
            .upgrade(async (tx) => {
            const checkpoint = (await tx
                .table(Table.BlockchainCheckpoint)
                .get(1));
            await tx.chainAnchors.bulkPut(anchorsFromCheckpoint(checkpoint));
        });
        // v16: drop `blockchainCheckpoint`, after v15 moved its row.
        this.dexie.version(16).stores({ [Table.BlockchainCheckpoint]: null });
        // v17 (protocol 1.0): the second clear. Rows that an earlier client wrote belong to networks
        // that no longer exist, and its block headers do not decode.
        this.dexie.version(17).stores({}).upgrade(clearStoreForProtocolV1);
        // v18: the logs that each transaction emitted, one row for each log, as the SQLite
        // `transaction_logs` table keeps them. The primary key orders the rows of a transaction by
        // emission. A transaction that the store applied before this version has no rows, so its
        // logs read as empty.
        this.dexie.version(18).stores({
            [Table.TransactionLogs]: indexes("[transactionId+logIndex]", "topic"),
        });
        // v19: the code registry. `codeMastForests` holds each MAST forest once, and `codeProcedures`
        // maps each procedure root to the forest that holds it. The procedure roots are also the
        // leaves of the code tree.
        this.dexie.version(19).stores({
            [Table.CodeMastForests]: indexes("commitment"),
            [Table.CodeProcedures]: indexes("procedureRoot"),
        });
        this.accountCodes = this.dexie.table(Table.AccountCode);
        this.latestAccountStorages = this.dexie.table(Table.LatestAccountStorage);
        this.historicalAccountStorages = this.dexie.table(Table.HistoricalAccountStorage);
        this.latestStorageMapEntries = this.dexie.table(Table.LatestStorageMapEntries);
        this.historicalStorageMapEntries = this.dexie.table(Table.HistoricalStorageMapEntries);
        this.latestAccountAssets = this.dexie.table(Table.LatestAccountAssets);
        this.historicalAccountAssets = this.dexie.table(Table.HistoricalAccountAssets);
        this.accountAuths = this.dexie.table(Table.AccountAuth);
        this.accountKeyMappings = this.dexie.table(Table.AccountKeyMapping);
        this.latestAccountHeaders = this.dexie.table(Table.LatestAccountHeaders);
        this.historicalAccountHeaders = this.dexie.table(Table.HistoricalAccountHeaders);
        this.addresses = this.dexie.table(Table.Addresses);
        this.transactions = this.dexie.table(Table.Transactions);
        this.transactionScripts = this.dexie.table(Table.TransactionScripts);
        this.transactionLogs = this.dexie.table(Table.TransactionLogs);
        this.inputNotes = this.dexie.table(Table.InputNotes);
        this.outputNotes = this.dexie.table(Table.OutputNotes);
        this.notesScripts = this.dexie.table(Table.NotesScripts);
        this.chainAnchors = this.dexie.table(Table.ChainAnchors);
        this.blockHeaders = this.dexie.table(Table.BlockHeaders);
        this.partialBlockchainNodes = this.dexie.table(Table.PartialBlockchainNodes);
        this.tags = this.dexie.table(Table.Tags);
        this.foreignAccountCode = this.dexie.table(Table.ForeignAccountCode);
        this.accountWitnesses = this.dexie.table(Table.AccountWitnesses);
        this.clientConfig = this.dexie.table(Table.ClientConfig);
        this.userSettings = this.dexie.table(Table.UserSettings);
        this.pswapLineages = this.dexie.table(Table.PswapLineages);
        this.codeMastForests = this.dexie.table(Table.CodeMastForests);
        this.codeProcedures = this.dexie.table(Table.CodeProcedures);
        this.dexie.on("populate", (tx) => {
            seedProtocolV1Store(tx)
                /* v8 ignore next 2: populate failure requires fake-indexeddb to simulate a write error, not modelable in unit tests */
                .catch((err) => logWebStoreError(err, "Failed to populate DB"));
        });
        // `open` refuses a newer store before Dexie touches it where `indexedDB.databases()` exists.
        // This sticky hook is the fallback for runtimes without it, and it also refuses Dexie's
        // automatic reopen after another tab upgraded the store under an open connection.
        this.dexie.on("ready", (db) => refuseNewerStore(db.name, db.backendDB().version, db.verno), true);
    }
    async open(clientVersion) {
        console.log(`Opening database ${this.dexie.name} for client version ${clientVersion}...`);
        this.clientVersion = clientVersion;
        try {
            await this.refuseInstalledNewerStore();
            await this.dexie.open();
            await this.ensureClientVersion(clientVersion);
            console.log("Database opened successfully");
            return true;
            /* v8 ignore next 4 — logWebStoreError always re-throws, so `return false` and this catch block are unreachable */
        }
        catch (err) {
            reportOpenFailure(storagePolicies.get(this.dexie.name)?.values(), err);
            logWebStoreError(err, "Failed to open database");
            return false;
        }
    }
    // Dexie 4 opens a store whose schema version is above this client's instead of failing with
    // VersionError, and first patches in any table or index the newer schema dropped, raising the
    // native version. Reading the installed version first refuses such a store untouched.
    async refuseInstalledNewerStore() {
        const installed = await this.installedVersion();
        if (installed !== undefined) {
            refuseNewerStore(this.dexie.name, installed, this.dexie.verno);
        }
    }
    // Best effort: the ready hook still refuses a newer store, so a databases() that rejects, or
    // never answers (Safari 14 can leave the first call pending), must not fail or stall the open.
    async installedVersion() {
        const { indexedDB } = Dexie.dependencies;
        if (typeof indexedDB?.databases !== "function") {
            return undefined;
        }
        let timer;
        const gaveUp = new Promise((resolve) => {
            timer = setTimeout(() => resolve(undefined), DATABASES_PROBE_TIMEOUT_MS);
        });
        try {
            const databases = await Promise.race([indexedDB.databases(), gaveUp]);
            return databases?.find((info) => info.name === this.dexie.name)?.version;
        }
        catch {
            return undefined;
        }
        finally {
            clearTimeout(timer);
        }
    }
    // Store version policy: a store is kept across client upgrades and downgrades. Every change to
    // a table's shape or to a stored value's encoding ships a Dexie version whose upgrade()
    // converts the existing rows, and dexie.open() has run them by now. The stamp written here
    // only records the last client for diagnostics and for a future cutover's threshold.
    async ensureClientVersion(clientVersion) {
        if (!clientVersion) {
            console.warn("openDatabase called without a client version; not stamping the store.");
            return;
        }
        if ((await readClientVersion(this.clientConfig)) !== clientVersion) {
            await this.persistClientVersion(clientVersion);
        }
    }
    async persistClientVersion(clientVersion) {
        await this.clientConfig.put({
            key: CLIENT_VERSION_SETTING_KEY,
            value: textEncoder.encode(clientVersion),
        });
    }
}
