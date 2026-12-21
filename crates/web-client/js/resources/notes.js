import {
  freeLive,
  isConsumableNow,
  isStandardPaymentNote,
  resolveAccountRef,
  resolveAddress,
  resolveNoteIdHex,
  resolveOwnedAccountId,
  waitBeforeNextPoll,
} from "../utils.js";

const MAX_TIMER_MS = 2_147_483_647;

export class NotesResource {
  #inner;
  #getWasm;
  #client;

  constructor(inner, getWasm, client) {
    this.#inner = inner;
    this.#getWasm = getWasm;
    this.#client = client;
  }

  async list(query) {
    this.#client.assertNotTerminated();
    const wasm = await this.#getWasm();
    const filter = buildNoteFilter(query, wasm);
    return await this.#inner.getInputNotes(filter);
  }

  /**
   * Browser-only bounded scan of input notes. The limit must be an integer
   * from 1 to 256. Use the last record's detailsCommitment().toHex() as the
   * exclusive next cursor. Each page reflects the store at the time of its
   * own read.
   */
  async listPage({ after, limit }) {
    this.#client.assertNotTerminated();
    if (!Number.isInteger(limit) || limit < 1 || limit > 256) {
      throw new RangeError(
        "Input note page limit must be an integer from 1 to 256"
      );
    }
    return await this.#inner.getInputNotesPage(after, limit);
  }

  async get(noteId) {
    this.#client.assertNotTerminated();
    const result = await this.#inner.getInputNote(resolveNoteIdHex(noteId));
    return result ?? null;
  }

  async listSent(query) {
    this.#client.assertNotTerminated();
    const wasm = await this.#getWasm();
    const filter = buildNoteFilter(query, wasm);
    return await this.#inner.getOutputNotes(filter);
  }

  // Payments the account can claim now. `listConsumable` keeps block-locked
  // notes and every other script, such as another trader's public PSWAP order,
  // which the screener lists for any account able to fill it.
  async listAvailable(opts) {
    this.#client.assertNotTerminated();
    const wasm = await this.#getWasm();
    // getConsumableNotes takes AccountId by value and frees the handle it is
    // given, so hand it one the SDK owns and leave the caller's AccountId usable.
    const accountId = resolveOwnedAccountId(opts.account, wasm);
    const accountIdHex = accountId.toString();
    const consumable = await this.#inner.getConsumableNotes(accountId);
    return consumable
      .filter(
        (c) =>
          isConsumableNow(c, accountIdHex) && isStandardPaymentNote(c, wasm)
      )
      .map((c) => c.inputNoteRecord());
  }

  /**
   * Runs full client sync before each check for currently consumable payments.
   * Resolves with all available P2ID and P2IDE records once `minCount` is met.
   * Existing payments count, and `onProgress` receives each check's count.
   * A sync or query already in flight can finish before a timeout is observed.
   * `terminate()` rejects an idle wait with `Client terminated` and clears its
   * timer. An in-flight sync or query still finishes, and a count that already
   * meets `minCount` still resolves.
   *
   * @param {import("../types/api-types").WaitForNotesOptions} options
   * @returns {Promise<InputNoteRecord[]>}
   */
  async waitFor({
    account,
    minCount = 1,
    timeout = 60_000,
    interval = 5_000,
    onProgress,
  }) {
    this.#client.assertNotTerminated();
    if (!Number.isInteger(minCount) || minCount < 1) {
      throw new RangeError("minCount must be a positive integer");
    }
    if (!Number.isInteger(timeout) || timeout < 0) {
      throw new RangeError("timeout must be a non-negative integer");
    }
    if (
      !Number.isInteger(interval) ||
      interval < 1 ||
      interval > MAX_TIMER_MS
    ) {
      throw new RangeError(
        `interval must be a positive integer no greater than ${MAX_TIMER_MS}`
      );
    }

    const start = Date.now();
    // Each query takes its WASM account ID by value.
    const accountHex = resolveAccountRef(
      account,
      await this.#getWasm()
    ).toString();
    while (true) {
      if (timeout > 0 && Date.now() - start >= timeout) {
        throw new Error(
          `Waiting for available payments timed out after ${timeout}ms`
        );
      }

      await this.#client.sync();
      const payments = await this.listAvailable({ account: accountHex });
      onProgress?.(payments.length);
      if (payments.length >= minCount) return payments;

      await waitBeforeNextPoll(start, timeout, interval, (cancel) =>
        this.#client._adoptIdleNoteWait(cancel)
      );
    }
  }

  async listConsumable(opts) {
    this.#client.assertNotTerminated();
    const wasm = await this.#getWasm();
    // getConsumableNotes takes AccountId by value and frees the handle it is
    // given, so hand it one the SDK owns and leave the caller's AccountId usable.
    const accountId =
      opts?.account == null
        ? undefined
        : resolveOwnedAccountId(opts.account, wasm);
    return await this.#inner.getConsumableNotes(accountId);
  }

  async screen(note, opts) {
    this.#client.assertNotTerminated();
    if (opts?.account == null) {
      return await this.#inner.getNoteConsumability(note);
    }
    const wasm = await this.#getWasm();
    const accountId = resolveAccountRef(opts.account, wasm);
    return await this.#inner.getNoteConsumabilityForAccount(note, accountId);
  }

  async import(noteFile) {
    this.#client.assertNotTerminated();
    return await this.#inner.importNoteFile(noteFile);
  }

  async export(noteId, opts) {
    this.#client.assertNotTerminated();
    const wasm = await this.#getWasm();
    const format = opts?.format ?? wasm.NoteExportFormat.Full;
    return await this.#inner.exportNoteFile(resolveNoteIdHex(noteId), format);
  }

  async fetchPrivate() {
    this.#client.assertNotTerminated();
    await this.#inner.fetchPrivateNotes();
  }

  async sendPrivate(opts) {
    this.#client.assertNotTerminated();
    const wasm = await this.#getWasm();

    if (!opts?.inclusionProof) {
      throw new Error(
        "sendPrivate requires inclusionProof: a NoteInclusionProof the transport verifies. " +
          "The recipient scans from the block the proof names. " +
          "For one of this client's own output notes, use sendPrivateOutput({ noteId, to }), " +
          "which reads the proof sync stored on the note."
      );
    }

    let note;
    const input = opts.note;
    // Check if input is a Note object (has .id() and .assets() but not .toNote())
    if (
      input &&
      typeof input === "object" &&
      typeof input.id === "function" &&
      typeof input.assets === "function" &&
      typeof input.toNote !== "function"
    ) {
      note = input;
    } else {
      const noteHex = resolveNoteIdHex(input);
      const noteRecord = await this.#inner.getInputNote(noteHex);
      if (!noteRecord) {
        throw new Error(`Note not found: ${noteHex}`);
      }
      note = noteRecord.toNote();
    }

    const address = resolveAddress(opts.to, wasm);
    await this.#inner.sendPrivateNote(note, address, opts.inclusionProof);
  }

  async sendPrivateOutput(opts) {
    this.#client.assertNotTerminated();
    const wasm = await this.#getWasm();
    const noteHex = resolveNoteIdHex(opts.noteId);
    const address = resolveAddress(opts.to, wasm);
    try {
      await this.#inner.sendPrivateOutputNote(noteHex, address);
    } finally {
      freeLive(address);
    }
  }
}

function buildNoteFilter(query, wasm) {
  if (!query) {
    return new wasm.NoteFilter(wasm.NoteFilterTypes.All, undefined);
  }

  if (query.ids) {
    const noteIds = query.ids.map((id) =>
      wasm.NoteId.fromHex(resolveNoteIdHex(id))
    );
    return new wasm.NoteFilter(wasm.NoteFilterTypes.List, noteIds);
  }

  if (query.scriptRoots) {
    // Copied through hex for the same reason as the nullifiers below.
    const scriptRoots = query.scriptRoots.map((root) =>
      wasm.Word.fromHex(typeof root === "string" ? root : root.toHex())
    );
    return new wasm.NoteFilter(
      wasm.NoteFilterTypes.ScriptRoots,
      undefined,
      scriptRoots
    );
  }

  if (query.nullifiers) {
    // Copied through hex: the by-value `Vec<Word>` argument consumes its handles in the
    // browser build, and a caller can reuse its array.
    const nullifiers = query.nullifiers.map((nullifier) =>
      wasm.Word.fromHex(
        typeof nullifier === "string" ? nullifier : nullifier.toHex()
      )
    );
    return new wasm.NoteFilter(
      wasm.NoteFilterTypes.Nullifiers,
      undefined,
      undefined,
      nullifiers
    );
  }

  if (query.detailsCommitments) {
    return new wasm.NoteFilter(
      wasm.NoteFilterTypes.DetailsCommitments,
      undefined,
      undefined,
      undefined,
      query.detailsCommitments.map((value) => wasm.Word.fromHex(value))
    );
  }

  if (query.status) {
    const statusMap = {
      consumed: wasm.NoteFilterTypes.Consumed,
      committed: wasm.NoteFilterTypes.Committed,
      expected: wasm.NoteFilterTypes.Expected,
      processing: wasm.NoteFilterTypes.Processing,
      unverified: wasm.NoteFilterTypes.Unverified,
    };
    const filterType = statusMap[query.status];
    if (filterType === undefined) {
      throw new Error(`Unknown note status: ${query.status}`);
    }
    return new wasm.NoteFilter(filterType, undefined);
  }

  return new wasm.NoteFilter(wasm.NoteFilterTypes.All, undefined);
}
