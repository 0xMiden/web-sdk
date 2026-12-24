import {
  CODE_REGISTRY_EPOCH_KEY,
  getDatabase,
  type MidenDatabase,
} from "./schema.js";
import { logWebStoreError, uint8ArrayToBase64 } from "./utils.js";

/** A MAST forest to add to the code registry, with its procedure roots. */
export interface CodeForestInput {
  commitment: string;
  mast: Uint8Array;
  procedureRoots: string[];
}

/** Returns the number of procedure roots in the code registry. */
export async function getProcedureCount(dbId: string) {
  try {
    return await getDatabase(dbId).codeProcedures.count();
  } catch (error) {
    logWebStoreError(error, "Error while counting code registry procedures");
  }
}

async function readCodeRegistryEpoch(db: MidenDatabase): Promise<string> {
  const row = await db.clientConfig.get(CODE_REGISTRY_EPOCH_KEY);
  return row ? new TextDecoder().decode(row.value) : "";
}

/** Returns the procedure count and import epoch of the code registry in one snapshot. */
export async function getCodeTreeStamp(dbId: string) {
  try {
    const db = getDatabase(dbId);
    return await db.dexie.transaction(
      "r",
      db.codeProcedures,
      db.clientConfig,
      async () => ({
        count: await db.codeProcedures.count(),
        epoch: await readCodeRegistryEpoch(db),
      })
    );
  } catch (error) {
    logWebStoreError(error, "Error while reading code tree stamp");
  }
}

/** Returns the procedure roots and import epoch of the code registry in one snapshot. */
export async function getCodeTreeState(dbId: string) {
  try {
    const db = getDatabase(dbId);
    return await db.dexie.transaction(
      "r",
      db.codeProcedures,
      db.clientConfig,
      async () => ({
        roots: await db.codeProcedures.toCollection().primaryKeys(),
        epoch: await readCodeRegistryEpoch(db),
      })
    );
  } catch (error) {
    logWebStoreError(error, "Error while reading code tree state");
  }
}

/** Returns the procedure roots of the code registry, which are the leaves of the code tree. */
export async function getProcedureRoots(dbId: string) {
  try {
    return await getDatabase(dbId).codeProcedures.toCollection().primaryKeys();
  } catch (error) {
    logWebStoreError(
      error,
      "Error while fetching code registry procedure roots"
    );
  }
}

/**
 * Adds the forests and their procedure roots to the code registry, in one transaction. A sync
 * calls it inside the sync transaction, so the code commits or rolls back with the rest of the
 * sync.
 *
 * A forest that is already stored is kept as it is. A procedure root that is already registered
 * keeps the forest that it was first registered with.
 */
export async function insertProcedures(
  dbId: string,
  forests: CodeForestInput[]
): Promise<void> {
  try {
    const db = getDatabase(dbId);
    await db.dexie.transaction(
      "rw",
      db.codeMastForests,
      db.codeProcedures,
      async () => {
        for (const forest of forests) {
          const missingRoots = await findUnregisteredRoots(db, forest);
          if (missingRoots.length === 0) {
            continue;
          }
          const stored = await db.codeMastForests.get(forest.commitment);
          if (stored === undefined) {
            await db.codeMastForests.add({
              commitment: forest.commitment,
              mast: forest.mast,
            });
          }
          await db.codeProcedures.bulkAdd(
            missingRoots.map((procedureRoot) => ({
              procedureRoot,
              commitment: forest.commitment,
            }))
          );
        }
      }
    );
  } catch (error) {
    logWebStoreError(error, "Error while inserting code registry procedures");
  }
}

/**
 * Returns the deduplicated procedure roots of the forest that are not registered yet, inside the
 * caller's transaction.
 */
async function findUnregisteredRoots(
  db: MidenDatabase,
  forest: CodeForestInput
): Promise<string[]> {
  // A forest can list the same procedure root more than once.
  const procedureRoots = [...new Set(forest.procedureRoots)];
  const registered = await db.codeProcedures.bulkGet(procedureRoots);
  return procedureRoots.filter((_, i) => registered[i] === undefined);
}

/**
 * Returns the forest that holds the procedure, or `null` if the procedure is not registered.
 */
export async function getProcedure(dbId: string, procedureRoot: string) {
  try {
    const db = getDatabase(dbId);
    return await db.dexie.transaction(
      "r",
      db.codeMastForests,
      db.codeProcedures,
      async () => {
        const procedure = await db.codeProcedures.get(procedureRoot);
        if (procedure === undefined) {
          return null;
        }
        const forest = await db.codeMastForests.get(procedure.commitment);
        /* v8 ignore next 3 - a procedure row is written together with its forest */
        if (forest === undefined) {
          return null;
        }
        return { mast: uint8ArrayToBase64(forest.mast) };
      }
    );
  } catch (error) {
    logWebStoreError(error, `Error while fetching procedure: ${procedureRoot}`);
  }
}
