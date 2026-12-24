import {
  getDatabase,
  JsVaultAsset,
  JsStorageSlot,
  JsStorageMapEntry,
  IBlockHeader,
} from "./schema.js";

import {
  upsertTransactionRecord,
  insertTransactionScript,
} from "./transactions.js";

import { upsertInputNote, upsertOutputNote } from "./notes.js";
import type { SerializedInputNoteData } from "./notes.js";

import {
  applyAccountPatch,
  applyFullAccountState,
  lockAccount,
  undoAccountStates,
} from "./accounts.js";
import { updateAccountWitness } from "./witnesses.js";
import { insertProcedures, type CodeForestInput } from "./code.js";
import {
  logWebStoreError,
  putPartialBlockchainNodesNoOverwrite,
  uint8ArrayToBase64,
} from "./utils.js";
import { Transaction } from "dexie";
import Dexie from "dexie";

export async function getNoteTags(dbId: string) {
  try {
    const db = getDatabase(dbId);
    const records = await db.tags.toArray();

    const processedRecords = records.map((record) => {
      record.sourceNoteId =
        record.sourceNoteId == "" ? undefined : record.sourceNoteId;
      record.sourceAccountId =
        record.sourceAccountId == "" ? undefined : record.sourceAccountId;
      record.sourceSubscriptionKey =
        record.sourceSubscriptionKey == ""
          ? undefined
          : record.sourceSubscriptionKey;
      return record;
    });

    return processedRecords;
  } catch (error) {
    logWebStoreError(error, "Error fetch tag record");
  }
}

export async function getSyncHeight(dbId: string) {
  try {
    const db = getDatabase(dbId);
    const record = await db.chainAnchors.orderBy("blockNum").last();
    if (record) {
      const data = {
        blockNum: record.blockNum,
      };
      return data;
    } else {
      return null;
    }
  } catch (error) {
    logWebStoreError(error, "Error fetching sync height");
  }
}

export async function getCurrentBlockchainPeaks(dbId: string) {
  try {
    const db = getDatabase(dbId);
    const record = await db.chainAnchors.orderBy("blockNum").last();
    if (!record || record.peaks.length === 0) {
      return {
        blockNum: record?.blockNum ?? 0,
        peaks: uint8ArrayToBase64(new Uint8Array()),
      };
    }
    return {
      blockNum: record.blockNum,
      peaks: uint8ArrayToBase64(record.peaks),
    };
  } catch (error) {
    logWebStoreError(error, "Error fetching current blockchain peaks");
  }
}

/** Returns the chain MMR peaks committed by the header of `blockNum`, or `null` when no state
 *  sync reached that block or `pruneChainAnchors` removed its row. */
export async function getBlockchainPeaksByBlockNum(
  dbId: string,
  blockNum: number
) {
  try {
    const db = getDatabase(dbId);
    const record = await db.chainAnchors.get(blockNum);
    if (!record) {
      return null;
    }
    return {
      blockNum: record.blockNum,
      peaks: uint8ArrayToBase64(record.peaks),
    };
  } catch (error) {
    logWebStoreError(error, "Error fetching blockchain peaks by block number");
  }
}

/** Deletes the chain anchors at the past sync heights up to `upToBlock`, inclusive. The genesis
 *  anchor and the anchor at the current sync height are kept. Returns the number of deleted
 *  anchors. */
export async function pruneChainAnchors(dbId: string, upToBlock: number) {
  try {
    const db = getDatabase(dbId);
    return await db.dexie.transaction("rw", db.chainAnchors, async () => {
      const current = await db.chainAnchors.orderBy("blockNum").last();
      const syncHeight = current?.blockNum ?? 0;
      if (upToBlock <= 0 || syncHeight <= 1) {
        return 0;
      }
      const upper = Math.min(upToBlock, syncHeight - 1);
      return await db.chainAnchors
        .where("blockNum")
        .between(0, upper, false, true)
        .delete();
    });
  } catch (error) {
    logWebStoreError(error, "Error pruning chain anchors");
  }
}

export async function addNoteTag(
  dbId: string,
  tag: Uint8Array,
  sourceNoteId: string,
  sourceAccountId: string,
  sourceSubscriptionKey?: string
) {
  try {
    const db = getDatabase(dbId);
    const tagArray = new Uint8Array(tag);
    const tagBase64 = uint8ArrayToBase64(tagArray);
    await db.tags.add({
      tag: tagBase64,
      sourceNoteId: sourceNoteId ? sourceNoteId : "",
      sourceAccountId: sourceAccountId ? sourceAccountId : "",
      sourceSubscriptionKey: sourceSubscriptionKey ? sourceSubscriptionKey : "",
    });
  } catch (error) {
    logWebStoreError(error, "Failed to add note tag");
  }
}

export async function removeNoteTag(
  dbId: string,
  tag: Uint8Array,
  sourceNoteId?: string,
  sourceAccountId?: string,
  sourceSubscriptionKey?: string
) {
  try {
    const db = getDatabase(dbId);
    const tagArray = new Uint8Array(tag);
    const tagBase64 = uint8ArrayToBase64(tagArray);
    const subscriptionKey = sourceSubscriptionKey ? sourceSubscriptionKey : "";

    return await db.tags
      .where({
        tag: tagBase64,
        sourceNoteId: sourceNoteId ? sourceNoteId : "",
        sourceAccountId: sourceAccountId ? sourceAccountId : "",
      })
      // Filtered in JS rather than via the `where` clause: rows written
      // before the column existed lack the property entirely, and a
      // `where` equality on `""` would never match them.
      .and((record) => (record.sourceSubscriptionKey ?? "") == subscriptionKey)
      .delete();
  } catch (error) {
    logWebStoreError(error, "Failed to remove note tag");
  }
}

interface FlattenedU8Vec {
  data(): Uint8Array;
  lengths(): number[];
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

interface SerializedTransactionData {
  id: string;
  details: Uint8Array;
  blockNum: number;
  scriptRoot?: Uint8Array;
  statusVariant: number;
  status: Uint8Array;
  txScript?: Uint8Array;
}

interface JsAccountUpdate {
  storageRoot: string;
  storageSlots: JsStorageSlot[];
  storageMapEntries: JsStorageMapEntry[];
  vaultRoot: string;
  assets: JsVaultAsset[];
  accountId: string;
  codeRoot: string;
  committed: boolean;
  nonce: string;
  accountCommitment: string;
  accountSeed?: Uint8Array;
  code?: Uint8Array;
}

interface JsAccountWitnessUpdate {
  accountId: string;
  witness: Uint8Array;
}

interface JsAccountPatchUpdate {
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
  code: Uint8Array;
  initialAccountCommitment: string;
}

interface JsStateSyncUpdate {
  blockNum: number;
  flattenedNewBlockHeaders: FlattenedU8Vec;
  newPeaks: Uint8Array;
  newBlockNums: number[];
  blockHasRelevantNotes: Uint8Array;
  serializedNodeIds: string[];
  serializedNodes: string[];
  committedNoteTagSources: string[];
  serializedInputNotes: SerializedInputNoteData[];
  serializedOutputNotes: SerializedOutputNoteData[];
  accountUpdates: JsAccountUpdate[];
  transactionUpdates: SerializedTransactionData[];
  accountWitnesses?: JsAccountWitnessUpdate[];
  /** Incremental public-account patches, applied inside the sync transaction. */
  accountPatches?: JsAccountPatchUpdate[];
  /** Commitments of discarded account states to undo inside the sync transaction. */
  undoAccountCommitments?: string[];
  /** Accounts to lock inside the sync transaction. */
  lockedAccountIds?: string[];
  /** MAST forests to add to the code registry inside the sync transaction. */
  codeForests?: CodeForestInput[];
}

/**
 * Writes a sync result in one Dexie transaction: height, block headers and MMR nodes, notes,
 * transactions, account replacements and witnesses, patches, undo, locks and the code that the
 * sync adds to the code registry. These commit or
 * roll back together, so the height never moves past rows that were not written. The protocol
 * configuration is the one write outside it: the caller persists it first (a stored row without
 * its state write is unused, and the retried sync writes it again).
 *
 * The body may only await Dexie requests. Awaiting anything else (a WASM call, a fetch, a timer)
 * lets IndexedDB auto-commit the transaction, so every value is computed by the caller first and
 * passed in ready to write.
 */
export async function applyStateSync(
  dbId: string,
  stateUpdate: JsStateSyncUpdate
) {
  const db = getDatabase(dbId);
  const {
    blockNum,
    flattenedNewBlockHeaders,
    newPeaks,
    newBlockNums,
    blockHasRelevantNotes,
    serializedNodeIds,
    serializedNodes,
    committedNoteTagSources,
    serializedInputNotes,
    serializedOutputNotes,
    accountUpdates,
    transactionUpdates,
  } = stateUpdate;
  const accountWitnesses = stateUpdate.accountWitnesses ?? [];
  const accountPatches = stateUpdate.accountPatches ?? [];
  const undoAccountCommitments = stateUpdate.undoAccountCommitments ?? [];
  const lockedAccountIds = stateUpdate.lockedAccountIds ?? [];
  const codeForests = stateUpdate.codeForests ?? [];

  const newBlockHeaders = reconstructFlattenedVec(flattenedNewBlockHeaders);

  const tablesToAccess = [
    db.chainAnchors,
    db.inputNotes,
    db.outputNotes,
    db.notesScripts,
    db.transactions,
    db.transactionScripts,
    db.blockHeaders,
    db.partialBlockchainNodes,
    db.tags,
    db.latestAccountHeaders,
    db.historicalAccountHeaders,
    db.latestAccountStorages,
    db.historicalAccountStorages,
    db.latestStorageMapEntries,
    db.historicalStorageMapEntries,
    db.latestAccountAssets,
    db.historicalAccountAssets,
    db.accountCodes,
    db.accountWitnesses,
    db.codeMastForests,
    db.codeProcedures,
  ];

  return await db.dexie.transaction("rw", tablesToAccess, async (tx) => {
    // Account locks, the undo of discarded transactions and incremental patches commit with the
    // rest of the sync, so a failure anywhere leaves the accounts as they were. They run in
    // sequence, in the order the sync computed them, before the independent writes below.
    for (const accountId of lockedAccountIds) {
      await lockAccount(dbId, accountId);
    }
    if (undoAccountCommitments.length > 0) {
      await undoAccountStates(dbId, undoAccountCommitments);
    }
    for (const patch of accountPatches) {
      await applyAccountPatch(
        dbId,
        patch.accountId,
        patch.nonce,
        patch.updatedSlots,
        patch.changedMapEntries,
        patch.changedAssets,
        patch.codeRoot,
        patch.storageRoot,
        patch.vaultRoot,
        patch.committed,
        patch.commitment,
        patch.code,
        patch.initialAccountCommitment
      );
    }

    if (codeForests.length > 0) {
      await insertProcedures(dbId, codeForests);
    }

    await Promise.all([
      Promise.all(
        serializedInputNotes.map((note) => {
          return upsertInputNote(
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
            note.consumedBlockHeight,
            note.consumedTxOrder,
            note.consumerAccountId
          );
        })
      ),
      Promise.all(
        serializedOutputNotes.map((note) => {
          return upsertOutputNote(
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
        })
      ),
      Promise.all(
        transactionUpdates.map((transactionRecord) => {
          const promises = [
            upsertTransactionRecord(
              dbId,
              transactionRecord.id,
              transactionRecord.details,
              transactionRecord.blockNum,
              transactionRecord.statusVariant,
              transactionRecord.status,
              transactionRecord.scriptRoot
            ),
          ];

          if (transactionRecord.scriptRoot && transactionRecord.txScript) {
            promises.push(
              insertTransactionScript(
                dbId,
                transactionRecord.scriptRoot,
                transactionRecord.txScript
              )
            );
          }

          return Promise.all(promises);
        })
      ),
      Promise.all(
        accountUpdates.map((accountUpdate) =>
          applyFullAccountState(dbId, {
            accountId: accountUpdate.accountId,
            nonce: accountUpdate.nonce,
            storageSlots: accountUpdate.storageSlots,
            storageMapEntries: accountUpdate.storageMapEntries,
            assets: accountUpdate.assets,
            codeRoot: accountUpdate.codeRoot,
            storageRoot: accountUpdate.storageRoot,
            vaultRoot: accountUpdate.vaultRoot,
            committed: accountUpdate.committed,
            accountCommitment: accountUpdate.accountCommitment,
            accountSeed: accountUpdate.accountSeed,
            code: accountUpdate.code,
          })
        )
      ),
      Promise.all(
        accountWitnesses.map((entry) =>
          updateAccountWitness(dbId, entry.accountId, entry.witness)
        )
      ),
      insertChainAnchor(tx, blockNum, newPeaks),
      updatePartialBlockchainNodes(tx, serializedNodeIds, serializedNodes),
      updateCommittedNoteTags(tx, committedNoteTagSources),
      Promise.all(
        newBlockHeaders.map((newBlockHeader, i) => {
          return updateBlockHeader(
            tx,
            newBlockNums[i],
            newBlockHeader,
            blockHasRelevantNotes[i] == 1
          );
        })
      ),
    ]);
  });
}

async function insertChainAnchor(
  tx: Transaction,
  blockNum: number,
  peaks: Uint8Array
) {
  try {
    // Only insert when moving forward, so a backward-going sync cannot make an older block the
    // sync height. Each row keeps the peaks of its own block, so the earlier anchors stay.
    const current = await tx.chainAnchors.orderBy("blockNum").last();
    if (!current || current.blockNum < blockNum) {
      await tx.chainAnchors.add({ blockNum, peaks });
    }
  } catch (error) {
    // logWebStoreError always re-throws, so a failure here aborts the whole
    // Dexie rw transaction rather than silently committing a partial update.
    logWebStoreError(error, "Failed to insert chain anchor");
  }
}

async function updateBlockHeader(
  tx: Transaction,
  blockNum: number,
  blockHeader: Uint8Array,
  hasClientNotes: boolean
) {
  try {
    const data = {
      blockNum: blockNum,
      header: blockHeader,
      hasClientNotes: hasClientNotes.toString(),
    };

    const existingBlockHeader = await (
      tx as Transaction & { blockHeaders: Dexie.Table<IBlockHeader, number> }
    ).blockHeaders.get(blockNum);

    if (!existingBlockHeader) {
      await (
        tx as Transaction & { blockHeaders: Dexie.Table }
      ).blockHeaders.add(data);
    }
  } catch (err) {
    /* v8 ignore next 2 -- IDB errors inside a Dexie tx abort the whole tx; this catch is unreachable */
    logWebStoreError(err, "Failed to insert block header");
  }
}

async function updatePartialBlockchainNodes(
  tx: Transaction,
  nodeIndexes: string[],
  nodes: string[]
) {
  try {
    if (nodeIndexes.length !== nodes.length) {
      throw new Error(
        "nodeIndexes and nodes arrays must be of the same length"
      );
    }

    if (nodeIndexes.length === 0) {
      return;
    }

    const data = nodes.map((node, index) => ({
      id: Number(nodeIndexes[index]),
      node: node,
    }));
    // Insert missing nodes and reject conflicting writes
    await putPartialBlockchainNodesNoOverwrite(
      (tx as Transaction & { partialBlockchainNodes: Dexie.Table })
        .partialBlockchainNodes,
      data
    );
  } catch (err) {
    logWebStoreError(err, "Failed to update partial blockchain nodes");
  }
}

async function updateCommittedNoteTags(
  tx: Transaction,
  committedNoteTagSources: string[]
) {
  try {
    for (let i = 0; i < committedNoteTagSources.length; i++) {
      const tagSource = committedNoteTagSources[i];
      await (tx as Transaction & { tags: Dexie.Table }).tags
        .where("sourceNoteId")
        .equals(tagSource)
        .delete();
    }
  } catch (error) {
    /* v8 ignore next 2 -- IDB errors inside a Dexie tx abort the whole tx; this catch is unreachable */
    logWebStoreError(error, "Failed to update committed note tags");
  }
}

function reconstructFlattenedVec(flattenedVec: FlattenedU8Vec) {
  const data = flattenedVec.data();
  const lengths = flattenedVec.lengths();

  let index = 0;
  const result: Uint8Array[] = [];
  lengths.forEach((length: number) => {
    result.push(data.slice(index, index + length));
    index += length;
  });
  return result;
}

export async function discardTransactions(
  dbId: string,
  transactions: string[]
) {
  try {
    const db = getDatabase(dbId);
    await db.transactions.where("id").anyOf(transactions).delete();
  } catch (err) {
    logWebStoreError(err, "Failed to discard transactions");
  }
}
