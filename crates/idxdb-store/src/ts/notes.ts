import {
  getDatabase,
  IInputNote,
  INotesScript,
  IOutputNote,
} from "./schema.js";
import Dexie, { type Transaction } from "dexie";

import { logWebStoreError, uint8ArrayToBase64 } from "./utils.js";

export async function getOutputNotes(dbId: string, states: Uint8Array) {
  try {
    const db = getDatabase(dbId);
    const { notes, scripts } = await db.dexie.transaction(
      "r",
      [db.outputNotes, db.notesScripts],
      async () => {
        const notes =
          states.length == 0
            ? await db.outputNotes.toArray()
            : await db.outputNotes
                .where("stateDiscriminant")
                .anyOf(states)
                .toArray();

        const scripts = await getNoteScripts(
          dbId,
          notes.map((note) => note.scriptRoot)
        );
        return { notes, scripts };
      }
    );
    return processOutputNotes(notes, scripts);
  } catch (err) {
    logWebStoreError(err, "Failed to get output notes");
  }
}

export async function getInputNotes(dbId: string, states: Uint8Array) {
  try {
    const db = getDatabase(dbId);
    const { notes, scripts } = await db.dexie.transaction(
      "r",
      [db.inputNotes, db.notesScripts],
      async () => {
        const notes =
          states.length === 0
            ? await db.inputNotes.toArray()
            : await db.inputNotes
                .where("stateDiscriminant")
                .anyOf(states)
                .toArray();

        const scripts = await getNoteScripts(
          dbId,
          notes.map((note) => note.scriptRoot)
        );
        return { notes, scripts };
      }
    );
    return processInputNotes(notes, scripts);
  } catch (err) {
    logWebStoreError(err, "Failed to get input notes");
  }
}

export async function getInputNotesPage(
  dbId: string,
  after: string | undefined,
  limit: number
) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 256) {
    throw new RangeError(
      "Input note page limit must be an integer from 1 to 256"
    );
  }
  const db = getDatabase(dbId);
  const { notes, scripts } = await db.dexie.transaction(
    "r",
    [db.inputNotes, db.notesScripts],
    async () => {
      const query =
        after === undefined
          ? db.inputNotes.orderBy("detailsCommitment")
          : db.inputNotes.where("detailsCommitment").above(after);
      const notes = await query.limit(limit).toArray();
      const scripts = await getNoteScripts(
        dbId,
        notes.map((note) => note.scriptRoot)
      );
      return { notes, scripts };
    }
  );
  return processInputNotes(notes, scripts);
}

export async function getInputNotesFromIds(dbId: string, noteIds: string[]) {
  try {
    const db = getDatabase(dbId);
    const { notes, scripts } = await db.dexie.transaction(
      "r",
      [db.inputNotes, db.notesScripts],
      async () => {
        const notes = await db.inputNotes
          .where("noteId")
          .anyOf(noteIds)
          .toArray();
        const scripts = await getNoteScripts(
          dbId,
          notes.map((note) => note.scriptRoot)
        );
        return { notes, scripts };
      }
    );
    return processInputNotes(notes, scripts);
  } catch (err) {
    logWebStoreError(err, "Failed to get input notes from IDs");
  }
}

export async function getInputNotesFromNullifiers(
  dbId: string,
  nullifiers: string[]
) {
  try {
    const db = getDatabase(dbId);
    const { notes, scripts } = await db.dexie.transaction(
      "r",
      [db.inputNotes, db.notesScripts],
      async () => {
        const notes = await db.inputNotes
          .where("nullifier")
          .anyOf(nullifiers)
          .toArray();
        const scripts = await getNoteScripts(
          dbId,
          notes.map((note) => note.scriptRoot)
        );
        return { notes, scripts };
      }
    );
    return processInputNotes(notes, scripts);
  } catch (err) {
    logWebStoreError(err, "Failed to get input notes from nullifiers");
  }
}

export async function getOutputNotesFromNullifiers(
  dbId: string,
  nullifiers: string[]
) {
  try {
    const db = getDatabase(dbId);
    const { notes, scripts } = await db.dexie.transaction(
      "r",
      [db.outputNotes, db.notesScripts],
      async () => {
        const notes = await db.outputNotes
          .where("nullifier")
          .anyOf(nullifiers)
          .toArray();
        const scripts = await getNoteScripts(
          dbId,
          notes.map((note) => note.scriptRoot)
        );
        return { notes, scripts };
      }
    );
    return processOutputNotes(notes, scripts);
  } catch (err) {
    logWebStoreError(err, "Failed to get output notes from nullifiers");
  }
}

export async function getInputNotesFromDetailsCommitments(
  dbId: string,
  detailsCommitments: string[]
) {
  try {
    const db = getDatabase(dbId);
    const { notes, scripts } = await db.dexie.transaction(
      "r",
      [db.inputNotes, db.notesScripts],
      async () => {
        const notes = await db.inputNotes
          .where("detailsCommitment")
          .anyOf(detailsCommitments)
          .toArray();
        const scripts = await getNoteScripts(
          dbId,
          notes.map((note) => note.scriptRoot)
        );
        return { notes, scripts };
      }
    );
    return processInputNotes(notes, scripts);
  } catch (err) {
    logWebStoreError(err, "Failed to get input notes from details commitments");
  }
}

export async function getInputNotesFromScriptRoots(
  dbId: string,
  scriptRoots: string[]
) {
  try {
    const db = getDatabase(dbId);
    const { notes, scripts } = await db.dexie.transaction(
      "r",
      [db.inputNotes, db.notesScripts],
      async () => {
        const notes = await db.inputNotes
          .where("scriptRoot")
          .anyOf(scriptRoots)
          .toArray();
        const scripts = await getNoteScripts(
          dbId,
          notes.map((note) => note.scriptRoot)
        );
        return { notes, scripts };
      }
    );
    return processInputNotes(notes, scripts);
  } catch (err) {
    logWebStoreError(err, "Failed to get input notes from script roots");
  }
}

// Consumed notes come back in on-chain execution order, as `Store::get_input_notes` specifies for
// `NoteFilter::Consumed`: block height, then transaction order within the block with notes that
// have none last, then details commitment, the tie-break `getInputNoteAfter` pages by.
export async function getInputNotesInConsumptionOrder(
  dbId: string,
  states: Uint8Array
) {
  try {
    const db = getDatabase(dbId);
    const { notes, scripts } = await db.dexie.transaction(
      "r",
      [db.inputNotes, db.notesScripts],
      async () => {
        const notes = await db.inputNotes
          .where("stateDiscriminant")
          .anyOf(states)
          .toArray();
        notes.sort(compareConsumption);

        const scripts = await getNoteScripts(
          dbId,
          notes.map((note) => note.scriptRoot)
        );
        return { notes, scripts };
      }
    );
    return processInputNotes(notes, scripts);
  } catch (err) {
    logWebStoreError(err, "Failed to get input notes in consumption order");
  }
}

// A missing height sorts first, as SQL NULL does in the SQLite store's ascending order, and a
// missing tx order sorts after every tx order of its block.
function compareConsumption(a: IInputNote, b: IInputNote): number {
  const byBlock = (a.consumedBlockHeight ?? -1) - (b.consumedBlockHeight ?? -1);
  if (byBlock !== 0) return byBlock;

  const byMissingOrder =
    (a.consumedTxOrder == null ? 1 : 0) - (b.consumedTxOrder == null ? 1 : 0);
  if (byMissingOrder !== 0) return byMissingOrder;

  const byTxOrder = (a.consumedTxOrder ?? 0) - (b.consumedTxOrder ?? 0);
  if (byTxOrder !== 0) return byTxOrder;
  // The details commitment is the primary key, so two notes never tie here.
  return a.detailsCommitment < b.detailsCommitment ? -1 : 1;
}

export async function getOutputNotesFromDetailsCommitments(
  dbId: string,
  detailsCommitments: string[]
) {
  try {
    const db = getDatabase(dbId);
    const { notes, scripts } = await db.dexie.transaction(
      "r",
      [db.outputNotes, db.notesScripts],
      async () => {
        const notes = await db.outputNotes
          .where("detailsCommitment")
          .anyOf(detailsCommitments)
          .toArray();
        const scripts = await getNoteScripts(
          dbId,
          notes.map((note) => note.scriptRoot)
        );
        return { notes, scripts };
      }
    );
    return processOutputNotes(notes, scripts);
  } catch (err) {
    logWebStoreError(
      err,
      "Failed to get output notes from details commitments"
    );
  }
}

export async function getOutputNotesFromIds(dbId: string, noteIds: string[]) {
  try {
    const db = getDatabase(dbId);
    const { notes, scripts } = await db.dexie.transaction(
      "r",
      [db.outputNotes, db.notesScripts],
      async () => {
        const notes = await db.outputNotes
          .where("noteId")
          .anyOf(noteIds)
          .toArray();
        const scripts = await getNoteScripts(
          dbId,
          notes.map((note) => note.scriptRoot)
        );
        return { notes, scripts };
      }
    );
    return processOutputNotes(notes, scripts);
  } catch (err) {
    logWebStoreError(err, "Failed to get output notes from IDs");
  }
}

// A sent note stores its script root only once its recipient is known, so a note
// without one never matches, as in the SQLite store. Output notes have no index on
// the root, so this reads the table through a filter.
export async function getOutputNotesFromScriptRoots(
  dbId: string,
  scriptRoots: string[]
) {
  try {
    const db = getDatabase(dbId);
    if (scriptRoots.length === 0) {
      return [];
    }
    const roots = new Set(scriptRoots);
    const { notes, scripts } = await db.dexie.transaction(
      "r",
      [db.outputNotes, db.notesScripts],
      async () => {
        const notes = await db.outputNotes
          .filter(
            (note) =>
              note.scriptRoot !== undefined && roots.has(note.scriptRoot)
          )
          .toArray();
        const scripts = await getNoteScripts(
          dbId,
          notes.map((note) => note.scriptRoot)
        );
        return { notes, scripts };
      }
    );
    return processOutputNotes(notes, scripts);
  } catch (err) {
    logWebStoreError(err, "Failed to get output notes from script roots");
  }
}

// Expected, Unverified, Committed, ProcessingAuthenticated and ProcessingUnauthenticated.
const UNSPENT_STATE_DISCRIMINANTS = [0, 1, 2, 4, 5];

export async function getUnspentInputNoteNullifiers(dbId: string) {
  try {
    const db = getDatabase(dbId);
    // Key-only read: no note rows are loaded. Notes without a nullifier are not in the index.
    const keys = await db.inputNotes
      .where("[stateDiscriminant+nullifier]")
      .inAnyRange(
        UNSPENT_STATE_DISCRIMINANTS.map((state) => [
          [state, Dexie.minKey],
          [state, Dexie.maxKey],
        ])
      )
      .keys();
    return keys.map((key) => (key as unknown as [number, string])[1]);
  } catch (err) {
    logWebStoreError(err, "Failed to get unspent input note nullifiers");
  }
}

export async function getNoteScript(dbId: string, scriptRoot: string) {
  try {
    const db = getDatabase(dbId);
    const noteScript = await db.notesScripts
      .where("scriptRoot")
      .equals(scriptRoot)
      .first();
    if (!noteScript) {
      return null;
    }
    return {
      noteScriptRoot: noteScript.scriptRoot,
      serializedNoteScript: uint8ArrayToBase64(noteScript.serializedNoteScript),
    };
  } catch (err) {
    logWebStoreError(err, "Failed to get note script from root");
  }
}

export async function upsertInputNote(
  dbId: string,
  detailsCommitment: string,
  noteId: string | undefined,
  assets: Uint8Array,
  attachments: Uint8Array,
  serialNumber: Uint8Array,
  inputs: Uint8Array,
  scriptRoot: string,
  serializedNoteScript: Uint8Array,
  nullifier: string | undefined,
  serializedCreatedAt: string,
  stateDiscriminant: number,
  state: Uint8Array,
  consumedBlockHeight?: number | null,
  consumedTxOrder?: number | null,
  consumerAccountId?: string | null,
  tx?: Transaction
) {
  const db = getDatabase(dbId);
  const doWork = async (t: Transaction) => {
    try {
      const data = {
        detailsCommitment,
        // noteId/nullifier are only known once the note's metadata is available.
        noteId: noteId ?? undefined,
        assets,
        attachments,
        serialNumber,
        inputs,
        scriptRoot,
        nullifier: nullifier ?? undefined,
        state,
        stateDiscriminant,
        serializedCreatedAt,
        // These fields are null for non-consumed notes.
        // Convert null -> undefined so Dexie omits them from compound indexes.
        consumedBlockHeight: consumedBlockHeight ?? undefined,
        consumedTxOrder: consumedTxOrder ?? undefined,
        consumerAccountId: consumerAccountId ?? undefined,
      };

      await t.inputNotes.put(data);

      const noteScriptData = {
        scriptRoot,
        serializedNoteScript,
      };

      await t.notesScripts.put(noteScriptData);
      /* v8 ignore next 3 — requires a mid-transaction Dexie write failure, not modelable with fake-indexeddb */
    } catch (error) {
      logWebStoreError(error, `Error inserting note: ${detailsCommitment}`);
      throw error;
    }
  };
  if (tx) return doWork(tx);
  return db.dexie.transaction("rw", db.inputNotes, db.notesScripts, doWork);
}

export interface SerializedInputNoteData {
  detailsCommitment: string;
  noteId?: string;
  noteAssets: Uint8Array;
  attachments: Uint8Array;
  serialNumber: Uint8Array;
  inputs: Uint8Array;
  noteScriptRoot: string;
  noteScript: Uint8Array;
  nullifier?: string;
  createdAt: string;
  stateDiscriminant: number;
  state: Uint8Array;
  consumedBlockHeight?: number;
  consumedTxOrder?: number;
  consumerAccountId?: string;
}

export async function upsertInputNotes(
  dbId: string,
  notes: SerializedInputNoteData[]
) {
  const db = getDatabase(dbId);
  await db.dexie.transaction(
    "rw",
    db.inputNotes,
    db.notesScripts,
    async (tx) => {
      for (const note of notes) {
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
          note.consumedBlockHeight,
          note.consumedTxOrder,
          note.consumerAccountId,
          tx
        );
      }
    }
  );
}

const INPUT_NOTE_CONSUMPTION_INDEX =
  "[consumerAccountId+consumedBlockHeight+consumedTxOrder+detailsCommitment]";

// Returns a one-element array so the caller's shape is uniform with the other readers. The
// cursor is compared as an index key rather than looked up, so it still resolves the right
// position once its own note is deleted.
export async function getInputNoteAfter(
  dbId: string,
  states: Uint8Array,
  consumerAccountId: string,
  blockStart: number | undefined,
  blockEnd: number | undefined,
  cursorBlockHeight: number | undefined,
  cursorTxOrder: number | undefined,
  cursorDetailsCommitment: string | undefined
) {
  try {
    const db = getDatabase(dbId);

    const hasCursor =
      cursorBlockHeight != null &&
      cursorTxOrder != null &&
      cursorDetailsCommitment != null;

    const result = await db.dexie.transaction(
      "r",
      [db.inputNotes, db.notesScripts],
      async () => {
        // The consumer leads the index, so every read is one consumer's slice. With a cursor,
        // `blockStart` is left to the predicate below: the cursor is the tighter lower bound.
        const lower = hasCursor
          ? [
              consumerAccountId,
              cursorBlockHeight,
              cursorTxOrder,
              cursorDetailsCommitment,
            ]
          : [consumerAccountId, blockStart ?? Dexie.minKey];
        const upper =
          blockEnd != null
            ? [consumerAccountId, blockEnd, Dexie.maxKey]
            : [consumerAccountId, Dexie.maxKey];

        const note = await db.inputNotes
          .where(INPUT_NOTE_CONSUMPTION_INDEX)
          .between(lower, upper, !hasCursor, true)
          .filter((n: IInputNote) => {
            if (states.length > 0 && !states.includes(n.stateDiscriminant))
              return false;
            if (blockStart != null && n.consumedBlockHeight! < blockStart)
              return false;
            return true;
          })
          .first();

        if (note == null) return { notes: [], scripts: [] };
        const notes = [note];
        const scripts = await getNoteScripts(
          dbId,
          notes.map((note) => note.scriptRoot)
        );
        return { notes, scripts };
      }
    );
    return processInputNotes(result.notes, result.scripts);
  } catch (err) {
    logWebStoreError(err, "Failed to get input note after cursor");
  }
}

export async function upsertOutputNote(
  dbId: string,
  detailsCommitment: string,
  noteId: string,
  assets: Uint8Array,
  attachments: Uint8Array,
  recipientDigest: string,
  metadata: Uint8Array,
  nullifier: string | undefined,
  expectedHeight: number,
  stateDiscriminant: number,
  state: Uint8Array,
  scriptRoot?: string | null,
  serializedNoteScript?: Uint8Array | null,
  tx?: Transaction
) {
  const db = getDatabase(dbId);
  const doWork = async (t: Transaction) => {
    try {
      const data = {
        detailsCommitment,
        noteId,
        assets,
        attachments,
        recipientDigest,
        metadata,
        nullifier: nullifier ? nullifier : undefined,
        expectedHeight,
        // Only known once the recipient is known.
        scriptRoot: scriptRoot ?? undefined,
        stateDiscriminant,
        state,
      };

      await t.outputNotes.put(data);

      if (scriptRoot && serializedNoteScript) {
        await t.notesScripts.put({ scriptRoot, serializedNoteScript });
      }
      /* v8 ignore next 3 — requires a mid-transaction Dexie write failure, not modelable with fake-indexeddb */
    } catch (error) {
      logWebStoreError(error, `Error inserting note: ${detailsCommitment}`);
      throw error;
    }
  };
  if (tx) return doWork(tx);
  return db.dexie.transaction("rw", db.outputNotes, db.notesScripts, doWork);
}

function processInputNotes(
  notes: IInputNote[],
  scriptRecords: (INotesScript | undefined)[]
) {
  const scripts = noteScriptsToBase64(scriptRecords);
  return notes.map((note) => {
    const assetsBase64 = uint8ArrayToBase64(note.assets);

    const serialNumberBase64 = uint8ArrayToBase64(note.serialNumber);

    const inputsBase64 = uint8ArrayToBase64(note.inputs);

    const stateBase64 = uint8ArrayToBase64(note.state);

    const attachmentsBase64 = uint8ArrayToBase64(note.attachments);

    return {
      assets: assetsBase64,
      serialNumber: serialNumberBase64,
      inputs: inputsBase64,
      createdAt: note.serializedCreatedAt,
      serializedNoteScript: scripts.get(note.scriptRoot),
      state: stateBase64,
      attachments: attachmentsBase64,
    };
  });
}

function processOutputNotes(
  notes: IOutputNote[],
  scriptRecords: (INotesScript | undefined)[]
) {
  const scripts = noteScriptsToBase64(scriptRecords);
  return notes.map((note) => {
    const assetsBase64 = uint8ArrayToBase64(note.assets);

    const metadataBase64 = uint8ArrayToBase64(note.metadata);

    const serializedNoteScriptBase64 = note.scriptRoot
      ? scripts.get(note.scriptRoot)
      : undefined;

    const stateBase64 = uint8ArrayToBase64(note.state);

    const attachmentsBase64 = uint8ArrayToBase64(note.attachments);

    return {
      assets: assetsBase64,
      recipientDigest: note.recipientDigest,
      metadata: metadataBase64,
      expectedHeight: note.expectedHeight,
      serializedNoteScript: serializedNoteScriptBase64,
      state: stateBase64,
      attachments: attachmentsBase64,
    };
  });
}

// Fetches the scripts for the given roots in one read. Empty roots are skipped, and roots without
// a stored script are absent from the returned records.
async function getNoteScripts(
  dbId: string,
  roots: (string | undefined)[]
): Promise<(INotesScript | undefined)[]> {
  const db = getDatabase(dbId);
  const uniqueRoots = [...new Set(roots.filter((root) => !!root))] as string[];
  if (uniqueRoots.length === 0) {
    return [];
  }
  return db.notesScripts.bulkGet(uniqueRoots);
}

function noteScriptsToBase64(
  records: (INotesScript | undefined)[]
): Map<string, string> {
  return new Map(
    records
      .filter((record) => record !== undefined)
      .map((record) => [
        record.scriptRoot,
        uint8ArrayToBase64(record.serializedNoteScript),
      ])
  );
}

export async function upsertNoteScript(
  dbId: string,
  scriptRoot: string,
  serializedNoteScript: Uint8Array
) {
  const db = getDatabase(dbId);
  return db.dexie.transaction(
    "rw",
    db.outputNotes,
    db.notesScripts,
    async (tx) => {
      try {
        const noteScriptData = {
          scriptRoot,
          serializedNoteScript,
        };

        await tx.notesScripts.put(noteScriptData);
        /* v8 ignore next 3 — requires a mid-transaction Dexie write failure, not modelable with fake-indexeddb */
      } catch (error) {
        logWebStoreError(error, `Error inserting note script: ${scriptRoot}`);
      }
    }
  );
}
