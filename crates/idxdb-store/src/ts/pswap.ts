import Dexie from "dexie";
import {
  getDatabase,
  type IPswapLineage,
  PSWAP_STATE_ACTIVE,
} from "./schema.js";
import { logWebStoreError, uint8ArrayToBase64 } from "./utils.js";

/** Returns the record of the lineage of `orderId`, or null if the store does not track it. */
export async function getPswapLineage(dbId: string, orderId: string) {
  try {
    const lineage = await getDatabase(dbId).pswapLineages.get(orderId);
    return lineage ? uint8ArrayToBase64(lineage.record) : null;
  } catch (error) {
    logWebStoreError(error, `Error while fetching PSWAP lineage: ${orderId}`);
  }
}

/** Returns the order id of the active lineage whose current tip is `tip`, or null. */
export async function getPswapOrderIdByTip(dbId: string, tip: string) {
  try {
    const lineage = await getDatabase(dbId)
      .pswapLineages.where("[state+currentTipNoteId]")
      .equals([PSWAP_STATE_ACTIVE, tip])
      .first();
    return lineage ? lineage.orderId : null;
  } catch (error) {
    logWebStoreError(
      error,
      `Error while fetching PSWAP lineage by tip: ${tip}`
    );
  }
}

/**
 * Selects the lineages that `getPswapLineages` returns: every lineage, the active lineages, or the
 * lineages of one creator.
 */
type PswapLineageFilter = "all" | "active" | { creatorAccountId: string };

/** Returns the records of the lineages that match the filter. */
export async function getPswapLineages(
  dbId: string,
  filter: PswapLineageFilter
) {
  try {
    const table = getDatabase(dbId).pswapLineages;
    let lineages: IPswapLineage[];
    if (filter === "all") {
      lineages = await table.toArray();
    } else if (filter === "active") {
      lineages = await table
        .where("[state+currentTipNoteId]")
        .between(
          [PSWAP_STATE_ACTIVE, Dexie.minKey],
          [PSWAP_STATE_ACTIVE, Dexie.maxKey]
        )
        .toArray();
    } else {
      lineages = await table
        .where("creatorAccountId")
        .equals(filter.creatorAccountId)
        .toArray();
    }
    return lineages.map((lineage) => uint8ArrayToBase64(lineage.record));
  } catch (error) {
    logWebStoreError(error, "Error while fetching PSWAP lineages");
  }
}

/**
 * Inserts the lineage, or replaces the stored lineage of the same order. Rejects an active lineage
 * whose tip is the tip of another active lineage, as the unique index of the SQLite store does.
 */
export async function upsertPswapLineage(
  dbId: string,
  orderId: string,
  creatorAccountId: string,
  currentTipNoteId: string,
  state: number,
  record: Uint8Array
): Promise<void> {
  const lineage: IPswapLineage = {
    orderId,
    creatorAccountId,
    currentTipNoteId,
    state,
    record,
  };
  try {
    const db = getDatabase(dbId);
    await db.dexie.transaction("rw", db.pswapLineages, async () => {
      if (lineage.state === PSWAP_STATE_ACTIVE) {
        const holder = await db.pswapLineages
          .where("[state+currentTipNoteId]")
          .equals([PSWAP_STATE_ACTIVE, lineage.currentTipNoteId])
          .first();
        if (holder && holder.orderId !== lineage.orderId) {
          throw new Error(
            `active PSWAP lineage ${holder.orderId} already has tip ${lineage.currentTipNoteId}`
          );
        }
      }
      await db.pswapLineages.put(lineage);
    });
  } catch (error) {
    logWebStoreError(
      error,
      `Error upserting PSWAP lineage: ${lineage.orderId}`
    );
  }
}
