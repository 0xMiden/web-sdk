import {
  getDatabase,
  ITransaction,
  ITransactionLog,
  ITransactionScript,
  JsStorageMapEntry,
  JsStorageSlot,
  JsVaultAsset,
} from "./schema.js";
import { logWebStoreError, mapOption, uint8ArrayToBase64 } from "./utils.js";
import type { Transaction } from "dexie";
import { applyAccountPatch, applyFullAccountState } from "./accounts.js";
import { upsertInputNote, upsertOutputNote } from "./notes.js";

interface ProcessedTransaction {
  scriptRoot?: string;
  details?: string;
  id: string;
  txScript?: string;
  blockNum: number;
  statusVariant: number;
  status?: string;
}

const IDS_FILTER_PREFIX = "Ids:";
const STATUS_FILTER_PREFIX = "Status:";

const STATUS_PENDING_VARIANT = 0;

export async function getTransactions(dbId: string, filter: string) {
  try {
    const db = getDatabase(dbId);
    return await db.dexie.transaction(
      "r",
      [db.transactions, db.transactionScripts],
      async () => {
        let transactionRecords: ITransaction[] = [];

        if (filter === "Uncommitted") {
          transactionRecords = await db.transactions
            .where("statusVariant")
            .equals(STATUS_PENDING_VARIANT)
            .toArray();
        } else if (filter.startsWith(STATUS_FILTER_PREFIX)) {
          const rawVariant = filter.substring(STATUS_FILTER_PREFIX.length);
          const variant = Number(rawVariant);
          transactionRecords =
            rawVariant.length > 0 && Number.isInteger(variant)
              ? await db.transactions
                  .where("statusVariant")
                  .equals(variant)
                  .toArray()
              : [];
        } else if (filter.startsWith(IDS_FILTER_PREFIX)) {
          const idsString = filter.substring(IDS_FILTER_PREFIX.length);
          const ids = idsString.split(",");

          if (ids.length > 0) {
            transactionRecords = await db.transactions
              .where("id")
              .anyOf(ids)
              .toArray();
          } else {
            transactionRecords = [];
          }
        } else {
          transactionRecords = await db.transactions.toArray();
        }

        if (transactionRecords.length === 0) {
          return [];
        }

        const scriptRoots = transactionRecords
          .map((transactionRecord) => {
            return transactionRecord.scriptRoot;
          })
          .filter((scriptRoot) => scriptRoot != undefined);

        const scripts = await db.transactionScripts
          .where("scriptRoot")
          .anyOf(scriptRoots)
          .toArray();

        const scriptMap: Map<string, Uint8Array> = new Map();
        scripts.forEach((script) => {
          if (script.txScript) {
            scriptMap.set(script.scriptRoot, script.txScript);
          }
        });

        const processedTransactions = transactionRecords.map(
          (transactionRecord) => {
            let txScriptBase64: undefined | string = undefined;
            if (transactionRecord.scriptRoot) {
              const txScript = scriptMap.get(transactionRecord.scriptRoot);

              if (txScript) {
                txScriptBase64 = uint8ArrayToBase64(txScript);
              }
            }

            const detailsBase64 = uint8ArrayToBase64(transactionRecord.details);

            const statusBase64 = uint8ArrayToBase64(transactionRecord.status);

            const data: ProcessedTransaction = {
              id: transactionRecord.id,
              details: detailsBase64,
              scriptRoot: transactionRecord.scriptRoot,
              txScript: txScriptBase64,
              blockNum: transactionRecord.blockNum,
              statusVariant: transactionRecord.statusVariant,
              status: statusBase64,
            };

            return data;
          }
        );

        return processedTransactions;
      }
    );
  } catch (err) {
    logWebStoreError(err, "Failed to get transactions");
  }
}

export async function insertTransactionScript(
  dbId: string,
  scriptRoot: Uint8Array,
  txScript: Uint8Array,
  tx?: Transaction
) {
  try {
    const db = getDatabase(dbId);
    const scriptRootArray = new Uint8Array(scriptRoot);
    const scriptRootBase64 = uint8ArrayToBase64(scriptRootArray);

    const data: ITransactionScript = {
      scriptRoot: scriptRootBase64,
      txScript: mapOption(txScript, (txScript) => new Uint8Array(txScript)),
    };

    await (tx || db).transactionScripts.put(data);
  } catch (error) {
    logWebStoreError(error, "Failed to insert transaction script");
    throw error;
  }
}

export async function upsertTransactionRecord(
  dbId: string,
  transactionId: string,
  details: Uint8Array,
  blockNum: number,
  statusVariant: number,
  status: Uint8Array,
  scriptRoot?: Uint8Array,
  tx?: Transaction
) {
  try {
    const db = getDatabase(dbId);
    const data = {
      id: transactionId,
      details,
      scriptRoot: mapOption(scriptRoot, (root) => uint8ArrayToBase64(root)),
      blockNum,
      statusVariant,
      status,
    };

    await (tx || db).transactions.put(data);
  } catch (err) {
    logWebStoreError(err, "Failed to insert proven transaction data");
    throw err;
  }
}

// TRANSACTION LOGS
// ================================================================================================

/** A log as the Rust side sends it. The topic is the encoded suffix and prefix. */
export interface JsTransactionLog {
  emitter: string;
  topic: Uint8Array;
  content: Uint8Array;
}

/** A stored log as the Rust side reads it. `topic` and `content` are base64 strings. */
interface ProcessedTransactionLog {
  emitter: string;
  topic: string;
  content: string;
}

/**
 * Writes the logs of a transaction, one row for each log, in emission order.
 *
 * The topic is stored as a base64 string, like the other indexed byte values of the store.
 */
export async function insertTransactionLogs(
  dbId: string,
  transactionId: string,
  logs: JsTransactionLog[]
) {
  try {
    const db = getDatabase(dbId);
    const rows: ITransactionLog[] = logs.map((log, logIndex) => ({
      transactionId,
      logIndex,
      emitter: log.emitter,
      topic: uint8ArrayToBase64(new Uint8Array(log.topic)),
      content: new Uint8Array(log.content),
    }));

    await db.dexie.transaction("rw", db.transactionLogs, async () => {
      await db.transactionLogs
        .where("[transactionId+logIndex]")
        .between([transactionId, 0], [transactionId, Infinity], true, true)
        .delete();
      if (rows.length > 0) {
        await db.transactionLogs.bulkPut(rows);
      }
    });
  } catch (error) {
    logWebStoreError(error, "Failed to insert transaction logs");
  }
}

/**
 * Inserts a transaction script (when present), transaction record, and logs atomically in a
 * single IndexedDB transaction.
 */
export async function insertProvenTransactionData(
  dbId: string,
  transactionId: string,
  details: Uint8Array,
  blockNum: number,
  statusVariant: number,
  status: Uint8Array,
  logs: JsTransactionLog[],
  scriptRoot?: Uint8Array,
  txScript?: Uint8Array
) {
  try {
    const db = getDatabase(dbId);
    await db.dexie.transaction(
      "rw",
      [db.transactionScripts, db.transactions, db.transactionLogs],
      async () => {
        if (scriptRoot && txScript) {
          await insertTransactionScript(dbId, scriptRoot, txScript);
        }
        await upsertTransactionRecord(
          dbId,
          transactionId,
          details,
          blockNum,
          statusVariant,
          status,
          scriptRoot
        );
        await insertTransactionLogs(dbId, transactionId, logs);
      }
    );
  } catch (error) {
    logWebStoreError(error, "Failed to insert proven transaction data");
  }
}

/**
 * Returns the logs that a stored transaction emitted, in emission order.
 *
 * Returns `undefined` if the store does not hold the transaction, and an empty array if the
 * transaction emitted no logs.
 */
export async function getTransactionLogs(dbId: string, transactionId: string) {
  try {
    const db = getDatabase(dbId);
    return await db.dexie.transaction(
      "r",
      db.transactions,
      db.transactionLogs,
      async (): Promise<ProcessedTransactionLog[] | undefined> => {
        // A transaction without logs has no rows in `transactionLogs`, so `transactions` tells
        // whether the store holds the transaction.
        if ((await db.transactions.get(transactionId)) === undefined) {
          return undefined;
        }

        // The primary key is `[transactionId+logIndex]`, so the rows come in emission order.
        const rows = await db.transactionLogs
          .where("[transactionId+logIndex]")
          .between([transactionId, 0], [transactionId, Infinity], true, true)
          .toArray();

        return rows.map((row) => ({
          emitter: row.emitter,
          topic: row.topic,
          content: uint8ArrayToBase64(row.content),
        }));
      }
    );
  } catch (error) {
    logWebStoreError(error, "Failed to get transaction logs");
  }
}

// BATCH APPLY
// ================================================================================================

interface SerializedTransactionRecord {
  id: string;
  details: Uint8Array;
  blockNum: number;
  statusVariant: number;
  status: Uint8Array;
  scriptRoot?: Uint8Array;
  txScript?: Uint8Array;
}

interface JsFullAccountState {
  accountId: string;
  nonce: string;
  storageSlots: JsStorageSlot[];
  storageMapEntries: JsStorageMapEntry[];
  assets: JsVaultAsset[];
  codeRoot: string;
  storageRoot: string;
  vaultRoot: string;
  committed: boolean;
  accountCommitment: string;
  accountSeed: Uint8Array | undefined;
  code?: Uint8Array;
}

interface JsDeltaAccountState {
  accountId: string;
  nonce: string;
  updatedSlots: JsStorageSlot[];
  changedMapEntries: JsStorageMapEntry[];
  changedAssets: JsVaultAsset[];
  codeRoot: string;
  storageRoot: string;
  vaultRoot: string;
  committed: boolean;
  commitment: string;
  code?: Uint8Array;
}

type JsBatchAccountState =
  | { kind: "full"; account: JsFullAccountState }
  | ({ kind: "delta" } & JsDeltaAccountState);

interface JsBatchNoteTag {
  tag: Uint8Array;
  sourceNoteId?: string;
  sourceAccountId?: string;
  sourceSubscriptionKey?: string;
}

interface SerializedInputNoteData {
  detailsCommitment: string;
  noteId: string;
  noteAssets: Uint8Array;
  attachments: Uint8Array;
  serialNumber: Uint8Array;
  inputs: Uint8Array;
  noteScriptRoot: string;
  noteScript: Uint8Array;
  nullifier: string;
  createdAt: string;
  stateDiscriminant: number;
  state: Uint8Array;
  consumedBlockHeight?: number;
  consumedTxOrder?: number;
  consumerAccountId?: string;
}

interface SerializedOutputNoteData {
  detailsCommitment: string;
  noteId: string;
  noteAssets: Uint8Array;
  attachments: Uint8Array;
  recipientDigest: string;
  metadata: Uint8Array;
  noteScriptRoot?: string;
  noteScript?: Uint8Array;
  nullifier?: string;
  expectedHeight: number;
  stateDiscriminant: number;
  state: Uint8Array;
}

interface JsBatchUpdatePayload {
  initialAccountCommitment: string;
  transactionRecord: SerializedTransactionRecord;
  transactionLogs: JsTransactionLog[];
  accountState: JsBatchAccountState;
  inputNotes: SerializedInputNoteData[];
  outputNotes: SerializedOutputNoteData[];
  tags: JsBatchNoteTag[];
}

/**
 * Applies a batch of transaction updates atomically inside a single Dexie transaction.
 *
 * All sub-operations that internally call `db.dexie.transaction()` are auto-joined by Dexie
 * as nested sub-transactions when run inside this parent transaction, provided the parent
 * scope is a superset of every sub-transaction scope.
 */
export async function applyTransactionBatch(
  dbId: string,
  payloads: JsBatchUpdatePayload[]
) {
  const db = getDatabase(dbId);

  await db.dexie.transaction(
    "rw",
    [
      db.transactions,
      db.transactionScripts,
      db.transactionLogs,
      db.latestAccountStorages,
      db.historicalAccountStorages,
      db.latestStorageMapEntries,
      db.historicalStorageMapEntries,
      db.latestAccountAssets,
      db.historicalAccountAssets,
      db.latestAccountHeaders,
      db.historicalAccountHeaders,
      db.accountCodes,
      db.inputNotes,
      db.outputNotes,
      db.notesScripts,
      db.tags,
    ],
    async () => {
      for (const payload of payloads) {
        const acct = payload.accountState;
        const accountId =
          acct.kind === "full" ? acct.account.accountId : acct.accountId;
        const current = await db.latestAccountHeaders.get(accountId);
        if (current?.accountCommitment !== payload.initialAccountCommitment) {
          throw new Error(
            `transaction input account commitment does not match persisted state for ${accountId}`
          );
        }
        // 1. Insert the transaction record (script first, then record), then its logs
        const rec = payload.transactionRecord;
        if (rec.scriptRoot && rec.txScript) {
          await insertTransactionScript(dbId, rec.scriptRoot, rec.txScript);
        }
        await upsertTransactionRecord(
          dbId,
          rec.id,
          rec.details,
          rec.blockNum,
          rec.statusVariant,
          rec.status,
          rec.scriptRoot
        );
        await insertTransactionLogs(dbId, rec.id, payload.transactionLogs);

        // 2. Apply account state (full or delta)
        if (acct.kind === "full") {
          await applyFullAccountState(dbId, acct.account);
        } else {
          await applyAccountPatch(
            dbId,
            acct.accountId,
            acct.nonce,
            acct.updatedSlots,
            acct.changedMapEntries,
            acct.changedAssets,
            acct.codeRoot,
            acct.storageRoot,
            acct.vaultRoot,
            acct.committed,
            acct.commitment,
            acct.code
          );
        }

        // 3. Upsert input and output notes
        for (const note of payload.inputNotes) {
          await upsertInputNote(
            dbId,
            note.detailsCommitment,
            note.noteId,
            note.noteAssets,
            note.attachments,
            note.serialNumber,
            note.inputs,
            note.noteScriptRoot,
            note.noteScript,
            note.nullifier,
            note.createdAt,
            note.stateDiscriminant,
            note.state,
            note.consumedBlockHeight ?? null,
            note.consumedTxOrder ?? null,
            note.consumerAccountId ?? null
          );
        }
        for (const note of payload.outputNotes) {
          await upsertOutputNote(
            dbId,
            note.detailsCommitment,
            note.noteId,
            note.noteAssets,
            note.attachments,
            note.recipientDigest,
            note.metadata,
            note.nullifier,
            note.expectedHeight,
            note.stateDiscriminant,
            note.state,
            note.noteScriptRoot,
            note.noteScript
          );
        }

        // 4. Add note tags (deduplicated within the transaction)
        for (const tagEntry of payload.tags) {
          const tagArray = new Uint8Array(tagEntry.tag);
          const tagBase64 = uint8ArrayToBase64(tagArray);
          const sourceNoteId = tagEntry.sourceNoteId ?? "";
          const sourceAccountId = tagEntry.sourceAccountId ?? "";
          const sourceSubscriptionKey = tagEntry.sourceSubscriptionKey ?? "";
          // Check for existing tag to avoid duplicates (mirrors the Rust add_note_tag logic).
          // sourceSubscriptionKey is unindexed, so filter on it in memory — distinct
          // subscriptions may share a tag and must remain separate rows.
          const existing = await db.tags
            .where({ tag: tagBase64, sourceNoteId, sourceAccountId })
            .filter(
              (t) => (t.sourceSubscriptionKey ?? "") === sourceSubscriptionKey
            )
            .first();
          if (!existing) {
            await db.tags.add({
              tag: tagBase64,
              sourceNoteId,
              sourceAccountId,
              sourceSubscriptionKey,
            });
          }
        }
      }
    }
  );
}
