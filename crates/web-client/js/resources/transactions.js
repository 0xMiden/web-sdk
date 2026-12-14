import {
  isConsumableNow,
  isQueryLimit,
  isStandardPaymentNote,
  resolveAccountRef,
  resolveOwnedAccountId,
  resolveNoteType,
  resolveTransactionIdHex,
  toAmount,
} from "../utils.js";

/** Preview operations that build their own request, and so cannot be anchored. */
export const PREVIEW_BUILT_IN_OPERATIONS = new Set([
  "send",
  "mint",
  "bridge",
  "consume",
  "swap",
  "pswapCreate",
  "pswapConsume",
  "pswapCancel",
]);

/**
 * Reject an `anchor` that is present but falsy — except `undefined`, which is
 * how an optional property spells "absent".
 *
 * Every anchored branch is selected by truthiness, so `{ anchor: null }` would
 * otherwise fall through and execute at the current tip: the one outcome
 * anchoring exists to prevent. It is easy to hit, because an anchor usually
 * lives in a state slot that holds `null` until the capture resolves, and
 * `cond && anchor` yields `false`.
 */
function assertAnchorValueUsable(opts) {
  const anchor = opts?.anchor;
  if (anchor === undefined || anchor) return;
  // String() rather than JSON.stringify: the latter throws on a BigInt and
  // renders NaN as "null", and this is an error path that must not itself fail.
  throw new Error(
    `anchor was ${String(anchor)}; await captureAnchor(request) before ` +
      "passing it, or omit the option entirely to execute at the current tip"
  );
}

/**
 * Reject an `anchor` passed to a method that cannot honor one.
 *
 * Only the request-taking methods can be anchored, because an anchor is
 * captured for a specific request. Everywhere else the option is meaningless —
 * but silently ignoring it executes at the tip while the caller believes their
 * transaction is pinned, which is the failure anchoring exists to prevent. The
 * names are close enough to confuse (`execute` vs `executeRequest`,
 * `submitBatch` vs `submit`) that this has to be loud.
 */
function rejectUnexpectedAnchor(opts, method, alternative) {
  if (opts?.anchor === undefined) return;
  throw new Error(
    `${method}() does not accept an anchor because it builds its own ` +
      `request; use ${alternative} with a request you captured the anchor for`
  );
}

/**
 * Builds an independent `TransactionProver` with the same configuration, from
 * its serialized descriptor.
 *
 * @param {*} prover - A `TransactionProver` that is not consumed by this call.
 * @returns {*} A new `TransactionProver`.
 */
function copyProver(prover) {
  return prover.constructor.deserialize(prover.serialize());
}

/**
 * Frees an internally copied `TransactionProver` if it was not already consumed
 * by wasm-bindgen (which zeroes `__wbg_ptr` when taking ownership by value).
 *
 * @param {*} prover - The copied prover handle to release if still live.
 */
function freeUnconsumedProver(prover) {
  if (typeof prover?.free !== "function") return;
  if ("__wbg_ptr" in prover && prover.__wbg_ptr === 0) return;
  try {
    prover.free();
  } catch {
    // Ignore cleanup errors so prover disposal never masks the proving outcome.
  }
}

/**
 * Prove an executed transaction, resolving the prover exactly the way the
 * one-shot `submit()` pipeline does: the per-call prover if given, else the
 * client's default prover, else the built-in local prover. Shared by
 * {@link TransactionExecution.prove} and the internal pipeline so the two can
 * never drift.
 *
 * @param {*} inner - The WASM WebClient.
 * @param {*} defaultProver - The client's configured default prover, or null.
 * @param {*} result - The execution result to prove.
 * @param {{ prover?: * }} [opts] - Optional per-call prover override.
 * @returns {Promise<*>} The proven transaction.
 */
async function proveResult(inner, defaultProver, result, opts) {
  const callerProver = opts?.prover;
  if (callerProver && callerProver !== defaultProver) {
    return await inner.proveTransaction(result, callerProver);
  }
  if (!defaultProver) {
    return await inner.proveTransaction(result);
  }
  // Worker mode only calls prover.serialize() on the main thread without
  // consuming the handle, so pass the shared default directly to avoid an
  // unfreed main-thread WASM allocation. Non-worker mode takes the prover by
  // value, so pass an independent copy and free it if unconsumed on failure.
  if (inner.worker) {
    return await inner.proveTransaction(result, defaultProver);
  }
  const prover = copyProver(defaultProver);
  try {
    return await inner.proveTransaction(result, prover);
  } finally {
    freeUnconsumedProver(prover);
  }
}

/**
 * Wraps a failed local apply that follows an accepted submit. A bare apply
 * error looks like a pre-submit failure and invites a double-spend retry.
 * Matches the code `code_from_error` assigns to the Rust post-submit variants.
 */
function applyAfterSubmitError(applyError, txId, height) {
  const txIdHex =
    typeof txId?.toHex === "function" ? txId.toHex() : String(txId);
  const wrapped = new Error(
    `Transaction ${txIdHex} was accepted into the node's mempool at block ${height} but the local store update failed. Do not resubmit the same transaction.`
  );
  wrapped.code = "ApplyTransactionAfterSubmitFailed";
  wrapped.cause = applyError;
  wrapped.transactionId = txIdHex;
  wrapped.submissionHeight = height;
  return wrapped;
}

/**
 * Sleeps one polling interval, cut short at a finite `timeout` measured from
 * `start`, so a polling loop gives up at its deadline rather than up to one
 * interval after it. `timeout: 0` (poll indefinitely) sleeps the full interval.
 *
 * @param {number} start - `Date.now()` when polling began.
 * @param {number} timeout - The polling timeout in ms, or 0 for none.
 * @param {number} interval - The polling interval in ms.
 * @returns {Promise<void>}
 */
function waitBeforeNextPoll(start, timeout, interval) {
  const sleepMs =
    timeout > 0
      ? Math.max(0, Math.min(interval, timeout - (Date.now() - start)))
      : interval;
  return new Promise((resolve) => setTimeout(resolve, sleepMs));
}

export class TransactionsResource {
  #inner;
  #getWasm;
  #client;

  constructor(inner, getWasm, client) {
    this.#inner = inner;
    this.#getWasm = getWasm;
    this.#client = client;
  }

  async send(opts) {
    rejectUnexpectedAnchor(opts, "send", "submit()");
    this.#client.assertNotTerminated();
    const wasm = await this.#getWasm();

    if (opts.returnNote === true) {
      // returnNote path — build the P2ID note in JS so we can return the Note
      // object to the caller (e.g. for out-of-band delivery to the recipient).
      if (opts.reclaimAfter != null || opts.timelockUntil != null) {
        throw new Error(
          "reclaimAfter and timelockUntil are not supported when returnNote is true"
        );
      }

      const amount = toAmount(opts.amount, "send");
      const senderId = resolveAccountRef(opts.account, wasm);
      const receiverId = resolveAccountRef(opts.to, wasm);
      const faucetId = resolveAccountRef(opts.token, wasm);
      const noteType = resolveNoteType(opts.type, wasm);

      const note = wasm.Note.createP2IDNote(
        senderId,
        receiverId,
        new wasm.NoteAssets([new wasm.FungibleAsset(faucetId, amount)]),
        noteType,
        new wasm.NoteAttachment()
      );

      // NoteArray constructor consumes its elements; use push(&note) to keep
      // `note` valid so we can return it to the caller below.
      const ownOutputs = new wasm.NoteArray();
      ownOutputs.push(note);
      const builder =
        await this.#inner.feeAwareTransactionRequestBuilder(senderId);
      const request = builder.withOwnOutputNotes(ownOutputs).build();

      const { txId, result } = await this.#submitOrSubmitWithProver(
        senderId,
        request,
        opts.prover
      );

      if (opts.waitForConfirmation) {
        await this.waitFor(txId.toHex(), { timeout: opts.timeout });
      }

      return { txId, note, result };
    }

    // Default path — note built in WASM with optional reclaim/timelock
    const { accountId, request } = await this.#buildSendRequest(opts, wasm);
    const { txId, result } = await this.#submitOrSubmitWithProver(
      accountId,
      request,
      opts.prover
    );

    if (opts.waitForConfirmation) {
      await this.waitFor(txId.toHex(), { timeout: opts.timeout });
    }

    return { txId, note: null, result };
  }

  /**
   * Builds a Public custom-script note carrying a NetworkAccountTarget
   * attachment, submits it as an own output note, and optionally waits for
   * confirmation. Provide exactly one of `recipient` or `script`.
   */
  async createNetworkNote(opts) {
    rejectUnexpectedAnchor(opts, "createNetworkNote", "submit()");
    this.#client.assertNotTerminated();
    const wasm = await this.#getWasm();

    if (opts.recipient && opts.script) {
      throw new Error(
        "createNetworkNote requires exactly one of `recipient` or `script`, not both."
      );
    }

    const senderId = resolveAccountRef(opts.account, wasm);

    const target =
      opts.target instanceof wasm.NetworkAccountTarget
        ? opts.target
        : new wasm.NetworkAccountTarget(
            resolveAccountRef(opts.target, wasm),
            opts.executionHint
          );

    const noteAssets = opts.assets
      ? new wasm.NoteAssets(
          (Array.isArray(opts.assets) ? opts.assets : [opts.assets]).map(
            (a) =>
              new wasm.FungibleAsset(
                resolveAccountRef(a.token, wasm),
                toAmount(a.amount, "createNetworkNote")
              )
          )
        )
      : new wasm.NoteAssets();

    const metadata = new wasm.NoteMetadata(
      senderId,
      wasm.NoteType.Public,
      wasm.NoteTag.withAccountTarget(target.targetId())
    );

    let recipient = opts.recipient;
    if (!recipient) {
      if (!opts.script) {
        throw new Error(
          "createNetworkNote requires either `recipient` or `script`."
        );
      }
      const storage = new wasm.NoteStorage(
        new wasm.FeltArray(
          (opts.inputs ?? []).map((value) => new wasm.Felt(value))
        )
      );
      recipient = wasm.NoteRecipient.fromScript(opts.script, storage);
    }

    const attachments = [target.toAttachment()];
    if (opts.attachment) {
      attachments.push(new wasm.NoteAttachment(opts.attachment));
    }

    const note = wasm.Note.withAttachments(
      noteAssets,
      metadata,
      recipient,
      attachments
    );

    // NoteArray constructor consumes its elements; use push(&note) to keep
    // `note` valid so we can return it to the caller.
    const ownOutputs = new wasm.NoteArray();
    ownOutputs.push(note);
    // Since 0.17 the kernel prices a NetworkAccountTarget note by calling
    // `estimate_note_fee` on the target, so the emitting transaction reads
    // foreign state. Declaring the account pins that state at the reference
    // block instead of leaving the client to resolve it lazily, which it can
    // only do for a public account it can reach.
    //
    // Pricing also caps this transaction at 20 blocks: `estimate_note_fee`
    // applies the standards' default expiration delta, and an expiration can
    // only be lowered, so it must be included within 20 blocks of its
    // reference block or the node rejects it as expired.
    const targetAccounts = new wasm.ForeignAccountArray();
    targetAccounts.push(
      wasm.ForeignAccount.public(
        target.targetId(),
        new wasm.AccountStorageRequirements()
      )
    );
    const builder =
      await this.#inner.feeAwareTransactionRequestBuilder(senderId);
    const request = builder
      .withOwnOutputNotes(ownOutputs)
      .withForeignAccounts(targetAccounts)
      .build();

    const { txId, result } = await this.#submitOrSubmitWithProver(
      senderId,
      request,
      opts.prover
    );

    if (opts.waitForConfirmation) {
      await this.waitFor(txId.toHex(), { timeout: opts.timeout });
    }

    return { txId, note, result };
  }

  async mint(opts) {
    rejectUnexpectedAnchor(opts, "mint", "submit()");
    this.#client.assertNotTerminated();
    const wasm = await this.#getWasm();
    const { accountId, request } = await this.#buildMintRequest(opts, wasm);

    const { txId, result } = await this.#submitOrSubmitWithProver(
      accountId,
      request,
      opts.prover
    );

    if (opts.waitForConfirmation) {
      await this.waitFor(txId.toHex(), { timeout: opts.timeout });
    }

    return { txId, result };
  }

  async bridge(opts) {
    rejectUnexpectedAnchor(opts, "bridge", "submit()");
    this.#client.assertNotTerminated();
    const wasm = await this.#getWasm();
    const { accountId, request } = await this.#buildB2AggRequest(opts, wasm);

    const { txId, result } = await this.#submitOrSubmitWithProver(
      accountId,
      request,
      opts.prover
    );

    if (opts.waitForConfirmation) {
      await this.waitFor(txId.toHex(), { timeout: opts.timeout });
    }

    return { txId, result };
  }

  /**
   * Withdraws USDCx through Circle xReserve by emitting one public burn note
   * that the USDCx faucet consumes. The amount, destination domain, and
   * recipient are validated before building the withdrawal request.
   */
  async withdrawUsdcx(opts) {
    rejectUnexpectedAnchor(opts, "withdrawUsdcx", "submit()");
    this.#client.assertNotTerminated();
    const wasm = await this.#getWasm();
    const { accountId, request } = await this.#buildXReserveBurnRequest(
      opts,
      wasm
    );

    const { txId, result } = await this.#submitOrSubmitWithProver(
      accountId,
      request,
      opts.prover
    );

    if (opts.waitForConfirmation) {
      await this.waitFor(txId.toHex(), { timeout: opts.timeout });
    }

    return { txId, result };
  }

  /**
   * Claims an inbound AggLayer deposit by emitting the public CLAIM note that
   * `bridgeAccount` consumes to mint it. The note is built with
   * `Note.createClaimNote` and submitted as an own output note of `account`.
   */
  async claimAggLayerDeposit(opts) {
    rejectUnexpectedAnchor(opts, "claimAggLayerDeposit", "submit()");
    this.#client.assertNotTerminated();
    // wasm-bindgen truncates or wraps a non-integer into the `u32` parameter.
    const scale = opts.scale;
    if (!Number.isInteger(scale) || scale < 0 || scale > 18) {
      throw new Error(
        "claimAggLayerDeposit: scale must be an integer from 0 to 18"
      );
    }
    const wasm = await this.#getWasm();
    const senderId = resolveAccountRef(opts.account, wasm);
    const bridgeId = resolveAccountRef(opts.bridgeAccount, wasm);

    const note = wasm.Note.createClaimNote(
      opts.proof,
      opts.leaf,
      scale,
      bridgeId,
      senderId
    );
    const ownOutputs = new wasm.NoteArray();
    ownOutputs.push(note);
    // A CLAIM note targets the bridge, so it is priced against the bridge like
    // any network note; see createNetworkNote.
    const bridgeAccounts = new wasm.ForeignAccountArray();
    bridgeAccounts.push(
      wasm.ForeignAccount.public(
        bridgeId,
        new wasm.AccountStorageRequirements()
      )
    );
    const builder =
      await this.#inner.feeAwareTransactionRequestBuilder(senderId);
    const request = builder
      .withOwnOutputNotes(ownOutputs)
      .withForeignAccounts(bridgeAccounts)
      .build();

    const { txId, result } = await this.#submitOrSubmitWithProver(
      senderId,
      request,
      opts.prover
    );

    if (opts.waitForConfirmation) {
      await this.waitFor(txId.toHex(), { timeout: opts.timeout });
    }

    return { txId, note, result };
  }

  async consume(opts) {
    rejectUnexpectedAnchor(opts, "consume", "submit()");
    this.#client.assertNotTerminated();
    const wasm = await this.#getWasm();
    const { accountId, request } = await this.#buildConsumeRequest(opts, wasm);

    const { txId, result } = await this.#submitOrSubmitWithProver(
      accountId,
      request,
      opts.prover
    );

    if (opts.waitForConfirmation) {
      await this.waitFor(txId.toHex(), { timeout: opts.timeout });
    }

    return { txId, result };
  }

  async consumeAll(opts) {
    rejectUnexpectedAnchor(opts, "consumeAll", "submit()");
    this.#client.assertNotTerminated();
    const wasm = await this.#getWasm();

    // getConsumableNotes takes AccountId by value and frees the handle it is
    // given, so hand it one the SDK owns and leave the caller's AccountId usable.
    const accountId = resolveOwnedAccountId(opts.account, wasm);
    const accountIdHex = accountId.toString();
    // The set notes.listAvailable returns. A block-locked note would fail the
    // whole transaction. Any script but P2ID or P2IDE can spend from the
    // account: consuming another trader's public PSWAP order fills it from this
    // vault, so such a note is consumed only when the caller names it.
    const consumable = (
      (await this.#inner.getConsumableNotes(accountId)) ?? []
    ).filter(
      (c) => isConsumableNow(c, accountIdHex) && isStandardPaymentNote(c, wasm)
    );

    if (consumable.length === 0) {
      return { txId: null, consumed: 0, remaining: 0 };
    }

    const total = consumable.length;
    const toConsume =
      opts.maxNotes != null ? consumable.slice(0, opts.maxNotes) : consumable;

    if (toConsume.length === 0) {
      return { txId: null, consumed: 0, remaining: total };
    }

    const notes = toConsume.map((c) => c.inputNoteRecord().toNote());

    // Both calls below take `&AccountId`, which borrows, so one copy serves both.
    const consumingAccountId = wasm.AccountId.fromHex(accountIdHex);
    const request = await this.#inner.newConsumeTransactionRequest(
      notes,
      consumingAccountId
    );

    const { txId, result } = await this.#submitOrSubmitWithProver(
      consumingAccountId,
      request,
      opts.prover
    );

    if (opts.waitForConfirmation) {
      await this.waitFor(txId.toHex(), { timeout: opts.timeout });
    }

    return {
      txId,
      consumed: toConsume.length,
      remaining: total - toConsume.length,
      result,
    };
  }

  async swap(opts) {
    rejectUnexpectedAnchor(opts, "swap", "submit()");
    this.#client.assertNotTerminated();
    const wasm = await this.#getWasm();
    const { accountId, request } = await this.#buildSwapRequest(opts, wasm);

    const { txId, result } = await this.#submitOrSubmitWithProver(
      accountId,
      request,
      opts.prover
    );

    if (opts.waitForConfirmation) {
      await this.waitFor(txId.toHex(), { timeout: opts.timeout });
    }

    return { txId, result };
  }

  /** Create a partial-swap (PSWAP) note. See {@link PswapCreateOptions}. */
  async pswapCreate(opts) {
    rejectUnexpectedAnchor(opts, "pswapCreate", "submit()");
    this.#client.assertNotTerminated();
    const wasm = await this.#getWasm();
    const { accountId, request } = await this.#buildPswapCreateRequest(
      opts,
      wasm
    );

    const { txId, result } = await this.#submitOrSubmitWithProver(
      accountId,
      request,
      opts.prover
    );

    if (opts.waitForConfirmation) {
      await this.waitFor(txId.toHex(), { timeout: opts.timeout });
    }

    return { txId, result };
  }

  /** Consume (fully or partially fill) a PSWAP note. See {@link PswapConsumeOptions}. */
  async pswapConsume(opts) {
    rejectUnexpectedAnchor(opts, "pswapConsume", "submit()");
    this.#client.assertNotTerminated();
    const wasm = await this.#getWasm();
    const { accountId, request } = await this.#buildPswapConsumeRequest(
      opts,
      wasm
    );

    const { txId, result } = await this.#submitOrSubmitWithProver(
      accountId,
      request,
      opts.prover
    );

    if (opts.waitForConfirmation) {
      await this.waitFor(txId.toHex(), { timeout: opts.timeout });
    }

    return { txId, result };
  }

  /** Cancel a PSWAP note as its creator and reclaim the offered asset. See {@link PswapCancelOptions}. */
  async pswapCancel(opts) {
    rejectUnexpectedAnchor(opts, "pswapCancel", "submit()");
    this.#client.assertNotTerminated();
    const wasm = await this.#getWasm();
    const { accountId, request } = await this.#buildPswapCancelRequest(
      opts,
      wasm
    );

    const { txId, result } = await this.#submitOrSubmitWithProver(
      accountId,
      request,
      opts.prover
    );

    if (opts.waitForConfirmation) {
      await this.waitFor(txId.toHex(), { timeout: opts.timeout });
    }

    return { txId, result };
  }

  /**
   * Dry-run a transaction to obtain the TransactionSummary pending
   * authorization (e.g. a multisig below its signing threshold). Rejects
   * with an error carrying `code: "TRANSACTION_ALREADY_AUTHORIZED"` (on
   * Node.js the code prefixes the message instead) when the transaction
   * executes successfully, since a fully authorized transaction produces
   * no summary. See {@link PreviewOptions}.
   *
   * With `operation: "custom"` you may pass an `anchor` from
   * {@link captureAnchor} to derive the summary at a pinned reference block
   * rather than the current sync height. A co-signer verifying a summary that
   * binds the reference block commitment must use the proposer's anchor:
   * deriving such a summary locally at a different height produces a
   * different summary and the comparison fails.
   *
   * The exception is a multisig request built by
   * `client.feeAwareTransactionRequestBuilder` or given its auth args by
   * `client.withFeeAwareAuth`: its summary binds the block its auth args name,
   * which miden-client tracks when it executes the request, so previewing it
   * without an anchor reproduces the proposal's summary at the current tip,
   * once this client has synced to at least that block. For a builder's
   * request that is the largest of `request.blockNumbers()`; a
   * `withFeeAwareAuth` copy does not declare it, so sync before previewing it.
   */
  async preview(opts) {
    this.#client.assertNotTerminated();
    const wasm = await this.#getWasm();

    assertAnchorValueUsable(opts);

    // Only `custom` can be anchored. Every other operation builds its request
    // here, so the caller cannot hold an anchor captured for it — accepting one
    // would execute against a request the anchor never tracked, surfacing as an
    // opaque error from deep inside the executor. An unrecognized operation
    // falls through to the switch, so it reports that rather than the anchor.
    if (opts.anchor && PREVIEW_BUILT_IN_OPERATIONS.has(opts.operation)) {
      throw new Error(
        `preview does not accept an anchor for operation "${opts.operation}"; ` +
          `capture one with captureAnchor(request) and use operation: "custom"`
      );
    }

    let accountId;
    let request;

    switch (opts.operation) {
      case "send": {
        ({ accountId, request } = await this.#buildSendRequest(opts, wasm));
        break;
      }
      case "mint": {
        ({ accountId, request } = await this.#buildMintRequest(opts, wasm));
        break;
      }
      case "bridge": {
        ({ accountId, request } = await this.#buildB2AggRequest(opts, wasm));
        break;
      }
      case "consume": {
        ({ accountId, request } = await this.#buildConsumeRequest(opts, wasm));
        break;
      }
      case "swap": {
        ({ accountId, request } = await this.#buildSwapRequest(opts, wasm));
        break;
      }
      case "pswapCreate": {
        ({ accountId, request } = await this.#buildPswapCreateRequest(
          opts,
          wasm
        ));
        break;
      }
      case "pswapConsume": {
        ({ accountId, request } = await this.#buildPswapConsumeRequest(
          opts,
          wasm
        ));
        break;
      }
      case "pswapCancel": {
        ({ accountId, request } = await this.#buildPswapCancelRequest(
          opts,
          wasm
        ));
        break;
      }
      case "custom": {
        accountId = resolveAccountRef(opts.account, wasm);
        request = opts.request;
        break;
      }
      default:
        throw new Error(`Unknown preview operation: ${opts.operation}`);
    }

    return opts.anchor
      ? await this.#inner.executeForSummaryAt(accountId, request, opts.anchor)
      : await this.#inner.executeForSummary(accountId, request);
  }

  /**
   * Execute a custom transaction script. Browser VM assertions can expose
   * optional MASM diagnostics as `error.masm`.
   */
  async execute(opts) {
    rejectUnexpectedAnchor(opts, "execute", "executeRequest() or submit()");
    this.#client.assertNotTerminated();
    const wasm = await this.#getWasm();
    const { accountId, request } = await this.#buildExecuteRequest(opts, wasm);

    const { txId, result } = await this.#submitOrSubmitWithProver(
      accountId,
      request,
      opts.prover
    );

    if (opts.waitForConfirmation) {
      await this.waitFor(txId.toHex(), { timeout: opts.timeout });
    }

    return { txId, result };
  }

  /**
   * Submit a heterogeneous batch of operations across one or more local
   * accounts. Each operation specifies which account it targets via `account`.
   * Each operation is executed and proven individually, then a single batch
   * proof is produced over all of them and submitted as one batch; the node
   * commits them together or not at all.
   * Every proof runs inside the batch primitive on the client's built-in local
   * prover, so `proverUrl` does not apply to batches.
   * In the browser the batch is forwarded to the client's Web Worker, so the
   * page's main thread stays responsive; without a worker (`useWorker: false`,
   * or no `Worker` in the environment), and on a mock client, it proves on the
   * calling thread and blocks it until it settles.
   * With an external keystore and a worker, `sign` waits without a limit unless
   * `callbackTimeoutMs` sets one, so a stalled signer holds the batch and later
   * worker calls. See
   * https://github.com/0xMiden/web-sdk/blob/main/crates/web-client/README.md#keystore-callback-timeouts
   *
   * @param {BatchOptions} opts - Batch options: the operations array, and
   *   `waitForConfirmation` / `timeout` (see `submitBatch`).
   * @returns {Promise<BatchSubmitResult>} The node's chain tip as of
   *   submission, not the block the batch commits in.
   */
  async batch(opts) {
    rejectUnexpectedAnchor(opts, "batch", "submit() per transaction");
    this.#client.assertNotTerminated();
    const wasm = await this.#getWasm();

    if (
      !opts ||
      !Array.isArray(opts.operations) ||
      opts.operations.length === 0
    ) {
      throw new Error("batch: `operations` must be a non-empty array");
    }

    // Build each TransactionRequest. Every operation carries its own
    // `account` — same-account batches just repeat the same value.
    const items = [];
    for (let i = 0; i < opts.operations.length; i++) {
      const op = opts.operations[i];
      if (!op?.account) {
        throw new Error(`batch: operation[${i}] is missing \`account\``);
      }
      let built;
      switch (op?.kind) {
        case "send":
          built = await this.#buildSendRequest(op, wasm);
          break;
        case "mint":
          built = await this.#buildMintRequest(op, wasm);
          break;
        case "consume":
          built = await this.#buildConsumeRequest(op, wasm);
          break;
        case "swap":
          built = await this.#buildSwapRequest(op, wasm);
          break;
        case "execute":
          built = await this.#buildExecuteRequest(op, wasm);
          break;
        case "custom":
          if (!op.request) {
            throw new Error(
              `batch: operation[${i}] of kind "custom" is missing \`request\``
            );
          }
          built = { request: op.request };
          break;
        default:
          throw new Error(
            `batch: operation[${i}] has unknown kind "${op?.kind}"`
          );
      }
      items.push({ account: op.account, request: built.request });
    }

    return this.submitBatch(items, opts);
  }

  /**
   * Submit pre-built TransactionRequests as an atomic batch. Lower-level
   * counterpart of `batch()` — for callers that already have built requests
   * paired with their target accounts.
   *
   * No fee conversion salt is declared here. miden-client commits the chain's
   * native conversion info while preparing each transaction, so requests against
   * ordinary accounts pay normally; a multisig account needs a salt declared on
   * the request itself, or the push fails with `FeeConversionInfoRequired`.
   * Because a batch proves each transaction as it is pushed, such a rejection
   * has already cost the proofs ahead of it — build multisig requests from
   * `client.feeAwareTransactionRequestBuilder`, or pass a finished one through
   * `client.withFeeAwareAuth` before batching it.
   *
   * @param {Array<{ account: AccountRef, request: TransactionRequest }>} items - Per-tx (account, request) pairs.
   * @param {object} [options] - Optional settings. `waitForConfirmation`
   *   resolves the call only once every transaction of the batch is committed,
   *   and rejects if the node discards one, if no stored transaction can be
   *   attributed to the batch (`Batch confirmation found no transactions to
   *   wait for`), or when `timeout` (default 60000 ms, 0 for none) runs out
   *   first. A sync or query already in flight still finishes first.
   *   Every transaction is proven inside the batch primitive by the client's
   *   built-in local prover, so `proverUrl` does not apply; the V1 batch API has
   *   no per-call prover override.
   *   In the browser the batch runs in the client's Web Worker where it has
   *   one, so the page's main thread stays responsive; see `batch()` for when
   *   it runs in-thread instead.
   *   With an external keystore and a worker, signing happens at push time
   *   and this wrapper treats a failed push as fatal, so one failed or timed
   *   out signature callback fails the whole batch. `sign` has no time limit
   *   unless `callbackTimeoutMs` sets one, so a stalled signer holds the batch
   *   and later worker calls. See
   *   https://github.com/0xMiden/web-sdk/blob/main/crates/web-client/README.md#keystore-callback-timeouts
   *   Relatedly, `lastAuthError()` reads the main-thread instance, so it does
   *   not report a forwarded batch's auth error.
   * @returns {Promise<BatchSubmitResult>} The node's chain tip as of
   *   submission, not the block the batch commits in.
   */
  async submitBatch(items, options) {
    rejectUnexpectedAnchor(options, "submitBatch", "submit() per transaction");
    this.#client.assertNotTerminated();
    const wasm = await this.#getWasm();

    if (!Array.isArray(items) || items.length === 0) {
      throw new Error("submitBatch: `items` must be a non-empty array");
    }

    const wasmItems = items.map((item, i) => {
      if (!item?.account) {
        throw new Error(`submitBatch: items[${i}] is missing \`account\``);
      }
      if (!item?.request) {
        throw new Error(`submitBatch: items[${i}] is missing \`request\``);
      }
      return new wasm.BatchItem(
        resolveAccountRef(item.account, wasm),
        item.request
      );
    });

    // The batch primitive returns no transaction ids. While waiting, one chain
    // slot reads every stored row, submits, and reads again; the new rows for
    // these items' accounts are the ones to wait for, in any status. So is a
    // discarded row that the submission reopened: a retried batch can have the
    // same ids as the discarded one it replaces.
    if (options?.waitForConfirmation) {
      let blockNumber;
      let before;
      let after;
      if (typeof this.#inner._submitNewTransactionBatchForWait === "function") {
        ({ blockNumber, before, after } =
          await this.#inner._submitNewTransactionBatchForWait(wasmItems));
      } else {
        // Node has no chain slot to hold: read, submit and read directly. A
        // sync between the calls could change a row, which the browser slot
        // rules out. A reopened id that is discarded again in that window is
        // left out, and the empty-list throw covers it when it was the only one.
        before = await this.#inner.getTransactions(
          wasm.TransactionFilter.all()
        );
        blockNumber = await this.#inner.submitNewTransactionBatch(wasmItems);
        after = await this.#inner.getTransactions(wasm.TransactionFilter.all());
      }
      const accounts = new Set(
        items.map((item) => resolveAccountRef(item.account, wasm).toString())
      );
      const beforeById = new Map(
        (before ?? []).map((tx) => [tx.id().toHex(), tx])
      );
      const isDiscarded = (tx) => tx.transactionStatus?.()?.isDiscarded();
      const batchTxIds = (after ?? [])
        .filter((tx) => {
          if (!accounts.has(tx.accountId().toString())) return false;
          const prior = beforeById.get(tx.id().toHex());
          return !prior || (isDiscarded(prior) && !isDiscarded(tx));
        })
        .map((tx) => tx.id().toHex());
      await this.#waitForBatch(batchTxIds, options);
      return { blockNumber };
    }

    const blockNumber = await this.#inner.submitNewTransactionBatch(wasmItems);
    return { blockNumber };
  }

  /**
   * Polls until every transaction in `txIds` is committed, a transaction is
   * discarded, or the timeout expires. The batch counterpart of `waitFor`.
   *
   * `txIds` are the batch accounts' new records in any status, plus a
   * discarded record this submission reopened. A discarded id still rejects,
   * and an empty list throws: a non-empty batch always records a row.
   * The batch primitive returns no ids, so a transaction that
   * another client instance on the same store writes for one of these accounts
   * during the submission cannot be told apart and is waited for as well.
   *
   * The block number the submission returned is not used: it is the node's
   * chain tip as of submission, which the client has usually reached already.
   *
   * @param {string[]} txIds - Transaction ids to wait for, as hex.
   * @param {object} [opts] - Polling options (timeout, interval). A finite
   *   `timeout` ends the wait between polls at the deadline. A sync or query
   *   already in flight still finishes first.
   */
  async #waitForBatch(txIds, opts) {
    if (txIds.length === 0) {
      throw new Error("Batch confirmation found no transactions to wait for");
    }

    const timeout = opts?.timeout ?? 60_000;
    const interval = opts?.interval ?? 5_000;
    const start = Date.now();
    const wasm = await this.#getWasm();

    while (true) {
      if (timeout > 0 && Date.now() - start >= timeout) {
        throw new Error(
          `Batch confirmation timed out after ${timeout}ms ` +
            `(waiting for ${txIds.length} transaction(s))`
        );
      }
      try {
        // Chain-only sync, as in waitFor: confirmation needs only on-chain
        // state, and polling survives an unavailable note transport endpoint.
        await this.#inner.syncChain();
      } catch {
        // Sync may fail transiently; continue polling
      }

      // Recreate filter each iteration: WASM consumes it by value
      const filter = wasm.TransactionFilter.ids(
        txIds.map((hex) => wasm.TransactionId.fromHex(hex))
      );
      const txs = (await this.#inner.getTransactions(filter)) ?? [];

      let committed = 0;
      for (const tx of txs) {
        const status = tx.transactionStatus?.();
        if (status?.isDiscarded()) {
          throw new Error(`Batch transaction rejected: ${tx.id().toHex()}`);
        }
        if (status?.isCommitted()) committed += 1;
      }
      if (committed === txIds.length) return;

      await waitBeforeNextPoll(start, timeout, interval);
    }
  }

  async #buildExecuteRequest(opts, wasm) {
    const accountId = resolveAccountRef(opts.account, wasm);

    let builder = (
      await this.#inner.feeAwareTransactionRequestBuilder(accountId)
    ).withCustomScript(opts.script);

    if (opts.foreignAccounts?.length) {
      const accounts = opts.foreignAccounts.map((fa) => {
        // Distinguish { id: AccountRef, storage? } wrapper objects from WASM types
        // (Account/AccountHeader expose .id() as a method, wrappers have .id as a property)
        const isWrapper =
          fa !== null &&
          typeof fa === "object" &&
          "id" in fa &&
          typeof fa.id !== "function";
        const id = resolveAccountRef(isWrapper ? fa.id : fa, wasm);
        const storage =
          isWrapper && fa.storage
            ? fa.storage
            : new wasm.AccountStorageRequirements();
        return wasm.ForeignAccount.public(id, storage);
      });
      builder = builder.withForeignAccounts(
        new wasm.ForeignAccountArray(accounts)
      );
    }

    return { accountId, request: builder.build() };
  }

  async executeProgram(opts) {
    this.#client.assertNotTerminated();
    const wasm = await this.#getWasm();
    const accountId = resolveAccountRef(opts.account, wasm);

    let foreignAccountsArray = new wasm.ForeignAccountArray();
    if (opts.foreignAccounts?.length) {
      const accounts = opts.foreignAccounts.map((fa) => {
        const isWrapper =
          fa !== null &&
          typeof fa === "object" &&
          "id" in fa &&
          typeof fa.id !== "function";
        const id = resolveAccountRef(isWrapper ? fa.id : fa, wasm);
        const storage =
          isWrapper && fa.storage
            ? fa.storage
            : new wasm.AccountStorageRequirements();
        return wasm.ForeignAccount.public(id, storage);
      });
      foreignAccountsArray = new wasm.ForeignAccountArray(accounts);
    }

    return await this.#inner.executeProgram(
      accountId,
      opts.script,
      opts.adviceInputs ?? new wasm.AdviceInputs(),
      foreignAccountsArray
    );
  }

  /**
   * Capture a {@link ChainAnchor} at the current sync height for `request`,
   * pinning the reference block that a later execution can replay against.
   *
   * The anchor tracks the blocks the request declares through
   * `withBlockNumbers` and the creation blocks of its authenticated input
   * notes, so it stays valid for that request once the chain advances. Pass it
   * back to {@link preview}, {@link executeRequest}, or {@link submit} via
   * their `anchor` option. Serialize it with `anchor.serialize()` to ship it
   * alongside a summary awaiting signatures.
   *
   * @param {TransactionRequest} request - The request the anchor is captured for.
   * @returns {Promise<ChainAnchor>} An anchor pinned to the current sync height.
   * @throws An error with `code` `"INVALID_CHAIN_ANCHOR"` (on Node.js the code
   * prefixes the message instead) if a sync lands mid-capture and leaves the
   * anchor internally inconsistent. Retry.
   */
  async captureAnchor(request) {
    this.#client.assertNotTerminated();
    if (!request) {
      throw new Error(
        `captureAnchor requires a request, received ${String(request)}; an ` +
          "anchor is captured for the notes a specific request consumes"
      );
    }
    return await this.#inner.chainAnchorForRequest(request);
  }

  async submit(account, request, opts) {
    this.#client.assertNotTerminated();
    assertAnchorValueUsable(opts);
    const wasm = await this.#getWasm();
    const accountId = resolveAccountRef(account, wasm);
    return await this.#submitOrSubmitWithProver(
      accountId,
      request,
      opts?.prover,
      opts?.anchor
    );
  }

  /**
   * Execute a transaction request locally — nothing is proven, submitted, or
   * persisted. Returns a {@link TransactionExecution} handle; advance the
   * lifecycle by chaining `.prove()` → `.submit()` → `.apply()`, benchmarking
   * or error-handling each stage independently. Use {@link submit} to run every
   * stage in one call.
   *
   * ```ts
   * const executed  = await client.transactions.executeRequest(account, request);
   * const proven    = await executed.prove({ prover });
   * const submitted = await proven.submit();
   * await submitted.apply();
   * ```
   *
   * The stages are NOT atomic as a group: awaiting other mutating calls on the
   * same account between them can interleave state. Drive the chain as an
   * uninterrupted sequence per account.
   *
   * @param {AccountRef} account - The account executing the transaction.
   * @param {TransactionRequest} request - The pre-built transaction request.
   * @param {{ anchor?: ChainAnchor }} [opts] - Pass `anchor` to execute against
   *   a pinned reference block instead of the current sync height, reproducing
   *   the summary that was signed at that block.
   * @returns {Promise<TransactionExecution>} A handle to the executed
   *   transaction, ready to prove.
   */
  async executeRequest(account, request, opts) {
    this.#client.assertNotTerminated();
    assertAnchorValueUsable(opts);
    const wasm = await this.#getWasm();
    const accountId = resolveAccountRef(account, wasm);
    const result = opts?.anchor
      ? await this.#inner.executeTransactionAt(accountId, request, opts.anchor)
      : await this.#inner.executeTransaction(accountId, request);
    return new TransactionExecution(this.#inner, this.#client, this, result);
  }

  /**
   * Submit a proof produced somewhere that shares nothing with this client —
   * e.g. a detached prover that never saw the local store. Returns a
   * {@link TransactionSubmission} handle; call `.apply()` on it to persist
   * locally. For the in-process flow prefer
   * `executeRequest(...)` → `.prove()` → `.submit()`, which threads the proof
   * and result for you.
   *
   * @param {ProvenTransaction} proof - A proof for `result`, proven elsewhere.
   * @param {TransactionResult} result - The matching execution result.
   * @returns {Promise<TransactionSubmission>} A handle to the submitted
   *   transaction, ready to apply.
   */
  async submitProven(proof, result) {
    this.#client.assertNotTerminated();
    const blockNumber = await this.#inner.submitProvenTransaction(
      proof,
      result
    );
    return new TransactionSubmission(
      this.#inner,
      this.#client,
      this,
      result,
      blockNumber
    );
  }

  /**
   * Resubmits an already-proven batch after an indeterminate admission response.
   *
   * When `batch` / `submitBatch` fails with
   * `code: "BATCH_SUBMISSION_OUTCOME_UNKNOWN"`, the node may or may not have
   * accepted the batch and nothing was recorded locally. Pass
   * `error.submission` (browser in-thread or Node.js) or
   * `{ submissionId: error.submissionId }` (browser Web Worker) to resend the
   * same proven bytes without re-proving. Do not call `batch` / `submitBatch`
   * again for that attempt: a new prove changes identities.
   *
   * After a successful retry, confirm with {@link waitFor} / `list` for the
   * transaction ids on the error (`error.transactionIds` or
   * `submission.transactionIds()`). A retry the node rejects as a conflict
   * usually means the original attempt landed, but it records nothing locally and
   * a sync does not insert the missing records: look the ids up on the node.
   *
   * @param {object|string} submission - ProvenBatchSubmission, worker
   *   `submissionId`, or `{ submissionId }` from the unknown-outcome error.
   * @returns {Promise<{ blockNumber: number }>} The node's chain tip on
   *   acceptance.
   */
  async retryProvenBatch(submission) {
    this.#client.assertNotTerminated();
    const blockNumber = await this.#inner.retryProvenBatch(submission);
    return { blockNumber };
  }

  /**
   * Records the transaction of a guarded multisig summary, which another
   * party (for example Guardian) executes and submits, as a pending
   * transaction. The account and its notes reflect the transaction right
   * away, and a later sync commits or discards it.
   *
   * Call it before the transaction can be included in a block, while the
   * local account is at the state the summary was built against.
   *
   * @param {TransactionSummary} summary - The summary of the transaction.
   * @returns {Promise<TransactionId>} The ID of the pending transaction.
   */
  async insertPending(summary) {
    this.#client.assertNotTerminated();
    return await this.#inner.insertPendingTransaction(summary);
  }

  /**
   * Discards a pending transaction, for example one that Guardian failed to
   * execute, restoring the account and releasing its input notes.
   *
   * @param {string|TransactionId} txId - The ID of the pending transaction.
   * @returns {Promise<boolean>} `false` if there is no pending transaction
   *   with that ID.
   */
  async discardPending(txId) {
    this.#client.assertNotTerminated();
    const wasm = await this.#getWasm();
    return await this.#inner.discardPendingTransaction(
      wasm.TransactionId.fromHex(resolveTransactionIdHex(txId))
    );
  }

  /**
   * Lists transactions, optionally narrowed by status or by id.
   *
   * Omitting `query`, or passing a shape this method does not recognise, returns every stored
   * transaction. The one exception is `{ expiredBefore }`: it was a valid filter until the
   * upstream client stopped deciding expiry in the store, and silently widening it to the
   * unfiltered query would hand a stale caller a superset of what it asked for, so it throws
   * instead. Read `TransactionRecord.expirationBlockNum()` and compare it yourself.
   *
   * A query with an `account`, a `limit`, or a `status` of `"pending"`, `"committed"` or
   * `"discarded"` returns the matching transactions newest first, at most `limit` of them,
   * and only those reach JavaScript. `status: "uncommitted"` with a `limit` reads as
   * `"pending"`. It cannot be combined with `ids`.
   *
   * @param {object} [query] - `{ status: "uncommitted" }`, `{ ids: [...] }` or
   * `{ account?, status?, limit? }`.
   * @returns {Promise<TransactionRecord[]>}
   * @throws {Error} If `query` carries a defined `expiredBefore` and neither
   * `status: "uncommitted"` nor `ids` — the two shapes that outranked the expiry filter
   * before it was removed, and still do. A bounded query (`account`, `limit` or a
   * `pending`, `committed` or `discarded` status) throws the same way.
   */
  async list(query) {
    this.#client.assertNotTerminated();
    const wasm = await this.#getWasm();

    let filter;
    if (!query) {
      filter = wasm.TransactionFilter.all();
    } else if (isBoundedTransactionQuery(query)) {
      if (query.expiredBefore !== undefined && query.status !== "uncommitted") {
        throw new Error(EXPIRED_BEFORE_REMOVED);
      }
      filter = buildTransactionQuery(query, wasm);
    } else if (query.status === "uncommitted") {
      filter = wasm.TransactionFilter.uncommitted();
    } else if (query.ids) {
      const txIds = query.ids.map((id) =>
        wasm.TransactionId.fromHex(resolveTransactionIdHex(id))
      );
      filter = wasm.TransactionFilter.ids(txIds);
    } else if (query.expiredBefore !== undefined) {
      // Sits exactly where the expiry filter used to be built, so it throws on the queries
      // that actually applied it and on no others: `status` and `ids` still win, as they
      // always did, and an undefined value still means "no filter" rather than an error.
      // The unknown-shape fallback below is `all()`, so without this branch a stale caller
      // would silently receive every transaction instead of the subset it asked for.
      throw new Error(EXPIRED_BEFORE_REMOVED);
    } else {
      filter = wasm.TransactionFilter.all();
    }

    return await this.#inner.getTransactions(filter);
  }

  /**
   * Polls for transaction confirmation.
   *
   * @param {string | TransactionId} txId - Transaction ID hex string or TransactionId object.
   * @param {WaitOptions} [opts] - Polling options.
   * @param {number} [opts.timeout=60000] - Wall-clock polling timeout in
   *   milliseconds. This is NOT a block height — it controls how long the
   *   client waits before giving up. Set to 0 to disable the timeout and poll
   *   indefinitely until the transaction is committed or discarded.
   * @param {number} [opts.interval=5000] - Polling interval in ms. When
   *   `timeout` is set, the wait between polls ends at the timeout, so
   *   `waitFor` gives up at the deadline rather than up to one interval later.
   *   A sync or query already in flight still finishes first.
   * @param {function} [opts.onProgress] - Called with the current status on
   *   each poll iteration ("pending", "submitted", or "committed").
   */
  async waitFor(txId, opts) {
    this.#client.assertNotTerminated();
    const hex = resolveTransactionIdHex(txId);
    const timeout = opts?.timeout ?? 60_000;
    const interval = opts?.interval ?? 5_000;
    const start = Date.now();

    const wasm = await this.#getWasm();

    while (true) {
      const elapsed = Date.now() - start;
      if (timeout > 0 && elapsed >= timeout) {
        throw new Error(
          `Transaction confirmation timed out after ${timeout}ms`
        );
      }

      try {
        // Chain-only sync is sufficient: confirmation only needs on-chain
        // state, and skipping NTL keeps polling alive when the note
        // transport endpoint is unavailable.
        await this.#inner.syncChain();
      } catch {
        // Sync may fail transiently; continue polling
      }

      // Recreate filter each iteration — WASM consumes it by value
      const filter = wasm.TransactionFilter.ids([
        wasm.TransactionId.fromHex(hex),
      ]);
      const txs = await this.#inner.getTransactions(filter);

      if (txs && txs.length > 0) {
        const tx = txs[0];
        const status = tx.transactionStatus?.();

        if (status) {
          if (status.isCommitted()) {
            opts?.onProgress?.("committed");
            return;
          }
          if (status.isDiscarded()) {
            throw new Error(`Transaction rejected: ${hex}`);
          }
        }

        opts?.onProgress?.("submitted");
      } else {
        opts?.onProgress?.("pending");
      }

      await waitBeforeNextPoll(start, timeout, interval);
    }
  }

  // ── Shared request builders ──

  async #buildSendRequest(opts, wasm) {
    const amount = toAmount(opts.amount, "send");
    const accountId = resolveAccountRef(opts.account, wasm);
    const targetId = resolveAccountRef(opts.to, wasm);
    const faucetId = resolveAccountRef(opts.token, wasm);
    const noteType = resolveNoteType(opts.type, wasm);

    const request = await this.#inner.newSendTransactionRequest(
      accountId,
      targetId,
      faucetId,
      noteType,
      amount,
      opts.reclaimAfter,
      opts.timelockUntil
    );
    return { accountId, request };
  }

  async #buildMintRequest(opts, wasm) {
    const amount = toAmount(opts.amount, "mint");
    const accountId = resolveAccountRef(opts.account, wasm);
    const targetId = resolveAccountRef(opts.to, wasm);
    const noteType = resolveNoteType(opts.type, wasm);

    // WASM signature: newMintTransactionRequest(target, faucet, noteType, amount)
    const request = await this.#inner.newMintTransactionRequest(
      targetId,
      accountId,
      noteType,
      amount
    );
    return { accountId, request };
  }

  async #buildB2AggRequest(opts, wasm) {
    const amount = toAmount(opts.amount, "bridge");
    const accountId = resolveAccountRef(opts.account, wasm);
    const bridgeAccountId = resolveAccountRef(opts.bridgeAccount, wasm);
    const faucetId = resolveAccountRef(opts.token, wasm);
    const destinationAddress = wasm.EthAddress.fromHex(opts.destinationAddress);

    const request = await this.#inner.newB2AggTransactionRequest(
      accountId,
      bridgeAccountId,
      faucetId,
      amount,
      opts.destinationNetwork,
      destinationAddress
    );
    return { accountId, request };
  }

  async #buildXReserveBurnRequest(opts, wasm) {
    const amount = toAmount(opts.amount, "withdrawUsdcx");
    const domain = opts.destinationDomain;
    if (!Number.isInteger(domain) || domain < 0 || domain > 0xffffffff) {
      throw new Error(
        "withdrawUsdcx: destinationDomain must be an integer from 0 to 4294967295"
      );
    }
    const recipientHex = opts.destinationRecipient;
    if (
      typeof recipientHex !== "string" ||
      !/^0x[0-9a-fA-F]{64}$/.test(recipientHex)
    ) {
      throw new Error(
        "withdrawUsdcx: destinationRecipient must be a 0x-prefixed 32-byte hex string"
      );
    }
    const accountId = resolveAccountRef(opts.account, wasm);
    const faucetId = resolveAccountRef(opts.token, wasm);
    const recipient = Uint8Array.from(
      recipientHex.slice(2).match(/../g),
      (byte) => parseInt(byte, 16)
    );

    const request = await this.#inner.newXReserveBurnTransactionRequest(
      accountId,
      faucetId,
      amount,
      domain,
      recipient
    );
    return { accountId, request };
  }

  async #buildConsumeRequest(opts, wasm) {
    const accountId = resolveAccountRef(opts.account, wasm);
    const noteInputs = Array.isArray(opts.notes) ? opts.notes : [opts.notes];

    const isDirectNote = (input) =>
      input !== null &&
      typeof input === "object" &&
      typeof input.id === "function" &&
      typeof input.toNote !== "function";

    const hasDirectNotes = noteInputs.some(isDirectNote);

    if (hasDirectNotes) {
      // At least one raw Note object — use NoteAndArgs builder path
      // (the only WASM path that accepts unauthenticated notes not in the store).
      const resolvedNotes = await Promise.all(
        noteInputs.map(async (input) => {
          if (isDirectNote(input)) return input;
          if (input && typeof input.toNote === "function")
            return input.toNote();
          return await this.#resolveNoteInput(input);
        })
      );

      const noteAndArgsArr = resolvedNotes.map(
        (note) => new wasm.NoteAndArgs(note, null)
      );
      const builder =
        await this.#inner.feeAwareTransactionRequestBuilder(accountId);
      const request = builder
        .withInputNotes(new wasm.NoteAndArgsArray(noteAndArgsArr))
        .build();
      return { accountId, request };
    }

    // Standard path: all inputs are IDs or records — look up from store.
    const notes = await Promise.all(
      noteInputs.map((input) => this.#resolveNoteInput(input))
    );
    const request = await this.#inner.newConsumeTransactionRequest(
      notes,
      accountId
    );
    return { accountId, request };
  }

  async #buildSwapRequest(opts, wasm) {
    const accountId = resolveAccountRef(opts.account, wasm);
    const offeredFaucetId = resolveAccountRef(opts.offer.token, wasm);
    const requestedFaucetId = resolveAccountRef(opts.request.token, wasm);
    const noteType = resolveNoteType(opts.type, wasm);
    const paybackNoteType = resolveNoteType(
      opts.paybackType ?? opts.type,
      wasm
    );

    const request = await this.#inner.newSwapTransactionRequest(
      accountId,
      offeredFaucetId,
      toAmount(opts.offer.amount, "swap"),
      requestedFaucetId,
      toAmount(opts.request.amount, "swap"),
      noteType,
      paybackNoteType
    );
    return { accountId, request };
  }

  async #buildPswapCreateRequest(opts, wasm) {
    const accountId = resolveAccountRef(opts.account, wasm);
    const offeredFaucetId = resolveAccountRef(opts.offer.token, wasm);
    const requestedFaucetId = resolveAccountRef(opts.request.token, wasm);
    const noteType = resolveNoteType(opts.type, wasm);
    const paybackNoteType = resolveNoteType(
      opts.paybackType ?? opts.type,
      wasm
    );

    const request = await this.#inner.newPswapCreateTransactionRequest(
      accountId,
      offeredFaucetId,
      toAmount(opts.offer.amount, "pswapCreate"),
      requestedFaucetId,
      toAmount(opts.request.amount, "pswapCreate"),
      noteType,
      paybackNoteType
    );
    return { accountId, request };
  }

  async #buildPswapConsumeRequest(opts, wasm) {
    const accountId = resolveAccountRef(opts.account, wasm);
    const note = await this.#resolveNoteInput(opts.note);
    const noteFillAmount = opts.noteFillAmount ?? 0n;

    const request = await this.#inner.newPswapConsumeTransactionRequest(
      note,
      accountId,
      toAmount(opts.fillAmount, "pswapConsume"),
      toAmount(noteFillAmount, "pswapConsume")
    );
    return { accountId, request };
  }

  async #buildPswapCancelRequest(opts, wasm) {
    const accountId = resolveAccountRef(opts.account, wasm);
    const note = await this.#resolveNoteInput(opts.note);

    const request = await this.#inner.newPswapCancelTransactionRequest(
      note,
      accountId
    );
    return { accountId, request };
  }

  async #resolveNoteInput(input) {
    if (typeof input === "string") {
      const record = await this.#inner.getInputNote(input);
      if (!record) {
        throw new Error(`Note not found: ${input}`);
      }
      return record.toNote();
    }
    // InputNoteRecord — unwrap to Note
    if (input && typeof input.toNote === "function") {
      return input.toNote();
    }
    // NoteId — has toString() but not toNote() or id() (unlike InputNoteRecord/Note).
    // Check for constructor.fromHex to distinguish from plain objects.
    if (
      input &&
      typeof input.toString === "function" &&
      typeof input.toNote !== "function" &&
      typeof input.id !== "function" &&
      input.constructor?.fromHex !== undefined
    ) {
      const hex = input.toString();
      const record = await this.#inner.getInputNote(hex);
      if (!record) {
        throw new Error(`Note not found: ${hex}`);
      }
      return record.toNote();
    }
    // Assume it's already a Note object
    return input;
  }

  // Submits exactly `request`: scripts it declares through withExpectedNtxScripts
  // are not registered here (the native submit does, this pipeline does not), so
  // a caller submits newRegisterNoteScriptsTransactionRequest first.
  async #submitOrSubmitWithProver(accountId, request, perCallProver, anchor) {
    const result = anchor
      ? await this.#inner.executeTransactionAt(accountId, request, anchor)
      : await this.#inner.executeTransaction(accountId, request);
    const proven = await proveResult(
      this.#inner,
      this.#client.defaultProver,
      result,
      { prover: perCallProver }
    );
    const txId = result.id();
    const height = await this.#inner.submitProvenTransaction(proven, result);
    try {
      await this.#inner.applyTransaction(result, height);
    } catch (applyError) {
      throw applyAfterSubmitError(applyError, txId, height);
    }
    return { txId, result };
  }
}

/**
 * A locally-executed transaction — nothing proven, submitted, or persisted yet.
 * First stage of the manual transaction lifecycle, returned by
 * {@link TransactionsResource.executeRequest}. Advance it with {@link prove}.
 */
class TransactionExecution {
  #inner;
  #client;
  #resource;
  #result;

  constructor(inner, client, resource, result) {
    this.#inner = inner;
    this.#client = client;
    this.#resource = resource;
    this.#result = result;
  }

  /** The raw execution artifact (account delta, output notes, …). */
  get result() {
    return this.#result;
  }

  /** The executed transaction's id. */
  get id() {
    return this.#result.id();
  }

  /**
   * Prove this execution. Uses the per-call prover when provided, falling back
   * to the client's default prover (or the built-in local prover). Pure
   * computation — touches neither the network nor the local store.
   *
   * A `TransactionProver` is consumed by the call: build (or clone) a fresh
   * prover per `prove()`. Reusing an already-passed prover silently falls back
   * to the built-in local prover.
   *
   * @param {ProveOptions} [opts] - Optional per-call prover override.
   * @returns {Promise<TransactionProof>} A handle to the proven transaction,
   *   ready to submit.
   */
  async prove(opts) {
    this.#client.assertNotTerminated();
    const proven = await proveResult(
      this.#inner,
      this.#client.defaultProver,
      this.#result,
      opts
    );
    return new TransactionProof(
      this.#inner,
      this.#client,
      this.#resource,
      proven,
      this.#result
    );
  }
}

/**
 * A proven transaction, ready for the network. Second stage of the manual
 * transaction lifecycle, returned by {@link TransactionExecution.prove}.
 * Advance it with {@link submit}.
 */
class TransactionProof {
  #inner;
  #client;
  #resource;
  #proof;
  #result;

  constructor(inner, client, resource, proof, result) {
    this.#inner = inner;
    this.#client = client;
    this.#resource = resource;
    this.#proof = proof;
    this.#result = result;
  }

  /** The raw proof — e.g. to serialize and submit from a different client. */
  get proof() {
    return this.#proof;
  }

  /** The execution result this proof was produced from. */
  get result() {
    return this.#result;
  }

  /**
   * Submit the proof to the network. Does NOT persist locally — call
   * {@link TransactionSubmission.apply} on the returned handle; skipping it
   * leaves the local store out of sync until the next full sync.
   *
   * @returns {Promise<TransactionSubmission>} A handle to the submitted
   *   transaction, ready to apply.
   */
  async submit() {
    this.#client.assertNotTerminated();
    const blockNumber = await this.#inner.submitProvenTransaction(
      this.#proof,
      this.#result
    );
    return new TransactionSubmission(
      this.#inner,
      this.#client,
      this.#resource,
      this.#result,
      blockNumber
    );
  }
}

/**
 * A submitted transaction. Final stage of the manual transaction lifecycle,
 * returned by {@link TransactionProof.submit}. Persist it locally with
 * {@link apply}, or block until it commits with {@link waitForConfirmation}.
 */
class TransactionSubmission {
  #inner;
  #client;
  #resource;
  #result;
  #blockNumber;

  constructor(inner, client, resource, result, blockNumber) {
    this.#inner = inner;
    this.#client = client;
    this.#resource = resource;
    this.#result = result;
    this.#blockNumber = blockNumber;
  }

  /** The block height the transaction was submitted at. */
  get blockNumber() {
    return this.#blockNumber;
  }

  /** The execution result that was submitted. */
  get result() {
    return this.#result;
  }

  /**
   * Persist the transaction into the local store, firing registered
   * transaction observers (e.g. PSWAP lineage tracking). Until this runs the
   * local store is unaware of the transaction.
   *
   * Browser stores require the stored account to match the execution input;
   * a mismatch rejects before changing account state or transaction history.
   * The node already accepted the transaction, so a local apply failure
   * rejects with `code: "ApplyTransactionAfterSubmitFailed"`, `transactionId`,
   * `submissionHeight` and the original error as `cause`. Do not resubmit.
   *
   * @returns {Promise<TransactionStoreUpdate>} The pre-apply store update.
   * @throws An error with `code` `"ApplyTransactionAfterSubmitFailed"` when the
   *   local store update fails.
   */
  async apply() {
    this.#client.assertNotTerminated();
    try {
      return await this.#inner.applyTransaction(
        this.#result,
        this.#blockNumber
      );
    } catch (applyError) {
      throw applyAfterSubmitError(
        applyError,
        this.#result.id(),
        this.#blockNumber
      );
    }
  }

  /**
   * Poll local sync height until the transaction commits on-chain. Convenience
   * wrapper over {@link TransactionsResource.waitFor}.
   *
   * @param {WaitOptions} [opts] - Polling options (timeout, interval, onProgress).
   */
  async waitForConfirmation(opts) {
    return await this.#resource.waitFor(this.#result.id().toHex(), opts);
  }
}

const TRANSACTION_STATUSES = ["pending", "committed", "discarded"];

const EXPIRED_BEFORE_REMOVED =
  "The { expiredBefore } transaction query was removed. Transaction expiry is decided " +
  "during state sync; read expiry from the transaction record instead.";

function isBoundedTransactionQuery(query) {
  return (
    query.account !== undefined ||
    query.limit !== undefined ||
    TRANSACTION_STATUSES.includes(query.status)
  );
}

function buildTransactionQuery(query, wasm) {
  if (query.ids) {
    throw new Error(
      "Transaction query ids cannot be combined with account, status or limit"
    );
  }
  const { limit } = query;
  if (limit !== undefined && !isQueryLimit(limit)) {
    throw new Error("Transaction query limit must be a positive integer");
  }
  const status = query.status === "uncommitted" ? "pending" : query.status;
  if (status !== undefined && !TRANSACTION_STATUSES.includes(status)) {
    throw new Error(`Unknown transaction status: ${status}`);
  }
  const account =
    query.account === undefined
      ? undefined
      : resolveAccountRef(query.account, wasm).toString();
  return wasm.TransactionFilter.query(account, status, limit);
}
